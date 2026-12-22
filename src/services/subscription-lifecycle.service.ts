import { DataSource, type Repository } from "typeorm";
import { DateUtils } from "typeorm/util/DateUtils";

import { KeySubscription } from "../models/KeySubscription.model";
import { logger as globalLogger, type AppLogger } from "../observability/logger";
import {
  evaluateSubscriptionState,
  normalizeSubscriptionType,
  type SubscriptionGracePolicy,
  type SubscriptionState,
} from "../lib/subscription-grace-policy";
import { ServiceError } from "../utils/service-error";
import type { DecodedSorobanEvent } from "../types/soroban.types";
import {
  normalizeTopic,
  readEventString,
  type ContractEventHandler,
} from "./contract-event-bus.service";

export const SUBSCRIPTION_LIFECYCLE_EVENTS = {
  renewed: "subscription_renewed",
} as const;

export const DEFAULT_SWEEP_BATCH_SIZE = 500;

export interface SubscriptionSweepResult {
  enteredGrace: number;
  expired: number;
  /** Transitions another replica (or a renewal) made first; skipped safely. */
  skippedConcurrent: number;
  durationMs: number;
}

export interface SubscriptionRenewalResult {
  renewed: boolean;
  /** State before the renewal; `null` when no subscription matched. */
  previousState: SubscriptionState | null;
  /** True when the renewal cancelled a pending grace expiration. */
  cancelledGrace: boolean;
  reason?: "not_found" | "stale_renewal";
  subscription?: KeySubscription;
}

export interface SubscriptionLifecycleServiceDependencies {
  policy: SubscriptionGracePolicy;
  now?: () => Date;
  logger?: AppLogger;
  batchSize?: number;
}

/**
 * Lifecycle of database-tracked subscriptions (issue #896):
 *
 *   active --(expiry_date passes)--> grace --(grace_ends_at passes)--> expired
 *      ^                               |                                 |
 *      +-------------- renew ----------+---------------------------------+
 *
 * Every transition is a single conditional UPDATE that names the state it
 * expects to leave. `status` and `is_active` always change in the same
 * statement, so access is lost atomically, and a transition that lost a race
 * (another replica's sweep, or a renewal that landed first) affects no rows
 * and is skipped rather than overwriting the newer state.
 *
 * Grace is anchored to the subscription's expiry date, not to the moment the
 * sweep notices it, and `grace_ends_at` is fixed when grace starts. A
 * scheduler restart or an outage therefore never extends grace, and a policy
 * change applies only to subscriptions that have not entered grace yet.
 */
export class SubscriptionLifecycleService implements ContractEventHandler {
  private readonly policy: SubscriptionGracePolicy;
  private readonly now: () => Date;
  private readonly logger: AppLogger;
  private readonly batchSize: number;

  constructor(
    private readonly dataSource: DataSource,
    {
      policy,
      now = () => new Date(),
      logger = globalLogger,
      batchSize = DEFAULT_SWEEP_BATCH_SIZE,
    }: SubscriptionLifecycleServiceDependencies
  ) {
    this.policy = policy;
    this.now = now;
    this.logger = logger;
    this.batchSize = batchSize > 0 ? batchSize : DEFAULT_SWEEP_BATCH_SIZE;
  }

  private get repo(): Repository<KeySubscription> {
    return this.dataSource.getRepository(KeySubscription);
  }

  /** Derived state of one row at `now`, using the same rule as the sweep. */
  describe(subscription: KeySubscription, now: Date = this.now()) {
    if (subscription.status === "expired") {
      return {
        state: "expired" as const,
        accessGranted: false,
        graceEndsAt: subscription.graceEndsAt,
      };
    }
    if (subscription.status === "grace" && subscription.graceEndsAt) {
      // Grace end is fixed when grace starts; a later policy change does not move it.
      const accessGranted = now.getTime() < subscription.graceEndsAt.getTime();
      return {
        state: accessGranted ? ("grace" as const) : ("expired" as const),
        accessGranted,
        graceEndsAt: subscription.graceEndsAt,
      };
    }
    return evaluateSubscriptionState({
      expiresAt: subscription.expiryDate,
      now,
      graceMs: this.policy.graceMsFor(subscription.subscriptionType),
    });
  }

  /**
   * Applies every due transition. Safe to run on several replicas at once and
   * after any amount of downtime: each row moves at most once per state.
   */
  async sweep(): Promise<SubscriptionSweepResult> {
    const startedAt = Date.now();
    const now = this.now();
    const result: SubscriptionSweepResult = {
      enteredGrace: 0,
      expired: 0,
      skippedConcurrent: 0,
      durationMs: 0,
    };

    // 1. Lapsed active subscriptions enter grace, or expire straight away when
    //    their grace (anchored at the expiry date) has already run out.
    let lastId: string | null = null;
    for (;;) {
      const qb = this.repo
        .createQueryBuilder("sub")
        .where("sub.status = :status", { status: "active" })
        .andWhere("sub.expiryDate IS NOT NULL")
        .andWhere("sub.expiryDate <= :now", { now: this.toDbDate(now) })
        .orderBy("sub.id", "ASC")
        .take(this.batchSize);
      if (lastId) qb.andWhere("sub.id > :lastId", { lastId });
      const rows = await qb.getMany();
      if (rows.length === 0) break;
      lastId = rows[rows.length - 1].id;

      for (const row of rows) {
        const evaluation = evaluateSubscriptionState({
          expiresAt: row.expiryDate,
          now,
          graceMs: this.policy.graceMsFor(row.subscriptionType),
        });
        const graceEndsAt = evaluation.graceEndsAt as Date;
        if (evaluation.state === "grace") {
          const moved = await this.transition(row.id, "active", now, {
            status: "grace",
            graceEndsAt,
            statusChangedAt: now,
          });
          if (!moved) {
            result.skippedConcurrent += 1;
            continue;
          }
          result.enteredGrace += 1;
          this.logger.info("subscription.grace.started", {
            subscriptionId: row.id,
            wallet: row.wallet,
            keyId: row.keyId,
            subscriptionType: normalizeSubscriptionType(row.subscriptionType),
            expiryDate: row.expiryDate?.toISOString(),
            graceEndsAt: graceEndsAt.toISOString(),
          });
        } else {
          const moved = await this.transition(row.id, "active", now, {
            status: "expired",
            isActive: false,
            graceEndsAt,
            expiredAt: now,
            statusChangedAt: now,
          });
          if (!moved) {
            result.skippedConcurrent += 1;
            continue;
          }
          result.expired += 1;
          this.logExpired(row, graceEndsAt, now, "active");
        }
      }
      if (rows.length < this.batchSize) break;
    }

    // 2. Subscriptions whose grace has run out lose access.
    lastId = null;
    for (;;) {
      const qb = this.repo
        .createQueryBuilder("sub")
        .where("sub.status = :status", { status: "grace" })
        .andWhere("sub.graceEndsAt <= :now", { now: this.toDbDate(now) })
        .orderBy("sub.id", "ASC")
        .take(this.batchSize);
      if (lastId) qb.andWhere("sub.id > :lastId", { lastId });
      const rows = await qb.getMany();
      if (rows.length === 0) break;
      lastId = rows[rows.length - 1].id;

      for (const row of rows) {
        const moved = await this.transition(row.id, "grace", now, {
          status: "expired",
          isActive: false,
          expiredAt: now,
          statusChangedAt: now,
        });
        if (!moved) {
          result.skippedConcurrent += 1;
          continue;
        }
        result.expired += 1;
        this.logExpired(row, row.graceEndsAt as Date, now, "grace");
      }
      if (rows.length < this.batchSize) break;
    }

    result.durationMs = Date.now() - startedAt;
    if (result.enteredGrace || result.expired || result.skippedConcurrent) {
      this.logger.info("subscription.grace.sweep_completed", { ...result });
    }
    return result;
  }

  /**
   * Extends a subscription to `expiryDate`, cancelling any pending grace
   * expiration and restoring access if it had already expired.
   *
   * The update only applies when it moves the expiry forward, so a delayed or
   * replayed renewal can never shorten a subscription or undo a newer one.
   */
  async renew(input: {
    wallet: string;
    keyId: string;
    expiryDate: Date;
    expiryLedger?: number | null;
    source?: string;
  }): Promise<SubscriptionRenewalResult> {
    const now = this.now();
    if (!(input.expiryDate instanceof Date) || Number.isNaN(input.expiryDate.getTime())) {
      throw new ServiceError("INVALID_RENEWAL", "Renewal expiry date is invalid.", 400);
    }
    if (input.expiryDate.getTime() <= now.getTime()) {
      throw new ServiceError("INVALID_RENEWAL", "Renewal expiry date must be in the future.", 400);
    }

    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(KeySubscription);
      const existing = await repo.findOne({ where: { wallet: input.wallet, keyId: input.keyId } });
      if (!existing) {
        this.logger.warn("subscription.renewal.unknown_subscription", {
          wallet: input.wallet,
          keyId: input.keyId,
          source: input.source,
        });
        return { renewed: false, previousState: null, cancelledGrace: false, reason: "not_found" };
      }

      const set: Partial<KeySubscription> = {
        expiryDate: input.expiryDate,
        status: "active",
        isActive: true,
        graceEndsAt: null,
        expiredAt: null,
        statusChangedAt: now,
      };
      if (input.expiryLedger !== undefined) set.expiryLedger = input.expiryLedger;

      const updated = await repo
        .createQueryBuilder()
        .update(KeySubscription)
        .set(set)
        .where("id = :id", { id: existing.id })
        .andWhere("(expiry_date IS NULL OR expiry_date < :expiryDate)", {
          expiryDate: this.toDbDate(input.expiryDate),
        })
        .execute();

      if (!updated.affected) {
        this.logger.info("subscription.renewal.stale", {
          subscriptionId: existing.id,
          wallet: input.wallet,
          keyId: input.keyId,
          currentExpiryDate: existing.expiryDate?.toISOString(),
          renewalExpiryDate: input.expiryDate.toISOString(),
          source: input.source,
        });
        return {
          renewed: false,
          previousState: existing.status,
          cancelledGrace: false,
          reason: "stale_renewal",
        };
      }

      const cancelledGrace = existing.status === "grace";
      this.logger.info("subscription.renewed", {
        subscriptionId: existing.id,
        wallet: input.wallet,
        keyId: input.keyId,
        previousState: existing.status,
        cancelledGrace,
        reactivated: existing.status === "expired",
        previousExpiryDate: existing.expiryDate?.toISOString(),
        expiryDate: input.expiryDate.toISOString(),
        source: input.source,
      });
      const subscription = await repo.findOneByOrFail({ id: existing.id });
      return { renewed: true, previousState: existing.status, cancelledGrace, subscription };
    });
  }

  topics(): string[] {
    return [SUBSCRIPTION_LIFECYCLE_EVENTS.renewed];
  }

  /**
   * Indexer entry point: a `subscription_renewed` event carrying the wallet,
   * the key and the new expiry (`expires_at`, unix seconds or ISO-8601).
   */
  async handle(event: DecodedSorobanEvent): Promise<void> {
    if (normalizeTopic(event.topic) !== SUBSCRIPTION_LIFECYCLE_EVENTS.renewed) return;
    const wallet = readEventString(event, ["wallet", "subscriber", "holder", "account"]);
    const keyId = readEventString(event, ["key_id", "keyId", "key_address", "keyAddress", "key"]);
    const expiryDate = parseEventExpiry(event);
    if (!wallet || !keyId || !expiryDate) {
      this.logger.warn("subscription.renewal.malformed_event", {
        txHash: event.txHash,
        topic: event.topic,
      });
      return;
    }
    try {
      await this.renew({ wallet, keyId, expiryDate, source: `event:${event.txHash}` });
    } catch (error) {
      if (error instanceof ServiceError && error.code === "INVALID_RENEWAL") {
        // A renewal that has already lapsed by the time it is indexed changes nothing.
        this.logger.warn("subscription.renewal.already_lapsed", {
          txHash: event.txHash,
          wallet,
          keyId,
          expiryDate: expiryDate.toISOString(),
        });
        return;
      }
      throw error;
    }
  }

  private async transition(
    id: string,
    from: SubscriptionState,
    now: Date,
    set: Partial<KeySubscription>
  ): Promise<boolean> {
    const qb = this.repo
      .createQueryBuilder()
      .update(KeySubscription)
      .set(set)
      .where("id = :id", { id })
      .andWhere("status = :from", { from });
    // Re-check the due condition in the same statement: a renewal that landed
    // after this row was read has moved the expiry and must win.
    if (from === "active") {
      qb.andWhere("expiry_date IS NOT NULL AND expiry_date <= :now", { now: this.toDbDate(now) });
    } else {
      qb.andWhere("grace_ends_at <= :now", { now: this.toDbDate(now) });
    }
    const result = await qb.execute();
    return (result.affected ?? 0) > 0;
  }

  private logExpired(
    row: KeySubscription,
    graceEndsAt: Date,
    now: Date,
    from: SubscriptionState
  ): void {
    this.logger.info("subscription.grace.expired", {
      subscriptionId: row.id,
      wallet: row.wallet,
      keyId: row.keyId,
      subscriptionType: normalizeSubscriptionType(row.subscriptionType),
      from,
      expiryDate: row.expiryDate?.toISOString(),
      graceEndsAt: graceEndsAt.toISOString(),
      expiredAt: now.toISOString(),
      // Non-zero when the sweep ran late (e.g. the scheduler was down).
      lateByMs: Math.max(0, now.getTime() - graceEndsAt.getTime()),
    });
  }

  /** SQLite stores datetimes as UTC strings; Postgres takes Date parameters. */
  private toDbDate(date: Date): Date | string {
    const type = this.dataSource.options.type;
    return type === "sqlite" || type === "better-sqlite3"
      ? DateUtils.mixedDateToUtcDatetimeString(date)
      : date;
  }
}

function parseEventExpiry(event: DecodedSorobanEvent): Date | null {
  const data = event.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const raw = record.expires_at ?? record.expiresAt ?? record.expiry_date ?? record.expiryDate;
  if (raw === undefined || raw === null) return null;
  let date: Date;
  if (typeof raw === "number" || typeof raw === "bigint" || /^\d+$/.test(String(raw))) {
    const seconds = Number(raw);
    if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
    date = new Date(seconds * 1000);
  } else {
    date = new Date(String(raw));
  }
  return Number.isNaN(date.getTime()) ? null : date;
}

export function createSubscriptionLifecycleService(
  dataSource: DataSource,
  dependencies: SubscriptionLifecycleServiceDependencies
): SubscriptionLifecycleService {
  return new SubscriptionLifecycleService(dataSource, dependencies);
}
