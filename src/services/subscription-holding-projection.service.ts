import Decimal from "decimal.js";
import type { DataSource } from "typeorm";

import { KeySubscription } from "../models/KeySubscription.model";
import { logger as globalLogger, type AppLogger } from "../observability/logger";
import { recordReliabilityMetric } from "../observability/reliability-metrics";
import type { DecodedSorobanEvent } from "../types/soroban.types";
import { normalizeTopic, type ContractEventHandler } from "./contract-event-bus.service";
import {
  HOLDING_EVENT_KEY_FIELDS,
  HOLDING_EVENT_WALLET_FIELDS,
  SUBSCRIPTION_EVENTS,
  holdingInvalidationScope,
  readHoldingEventField,
  type SubscriptionInvalidationScope,
  type SubscriptionStatusService,
} from "./subscription-status.service";

/** Counter names (prefixed `stellarsettle_` by the metrics registry). */
export const HOLDING_PROJECTION_METRICS = {
  applied: "subscription_holding_projections_applied_total",
  superseded: "subscription_holding_projections_superseded_total",
  failed: "subscription_holding_projections_failed_total",
  invalidationFailed: "subscription_entitlement_invalidation_failures_total",
} as const;

const BALANCE_FIELDS = ["balance", "new_balance", "newBalance", "amount"];
const MIN_BALANCE_FIELDS = ["min_balance", "minBalance", "min_holding", "minHolding"];
/** key_subscriptions balances are decimal(30, 7). */
const MAX_BALANCE_INTEGER_DIGITS = 23;

export type HoldingProjectionOutcome =
  /** The balance was written. */
  | "applied"
  /** A newer holding event had already been projected; nothing written. */
  | "superseded"
  /** No subscription row, or no balance in the event; only the cache is refreshed. */
  | "cache_only";

export interface HoldingProjectionResult {
  outcome: HoldingProjectionOutcome;
  scope: SubscriptionInvalidationScope;
  /** Subscription rows whose stored balance changed. */
  affectedSubscriptions: number;
  /** Cached statuses evicted; null when the cache could not be reached. */
  invalidatedCacheKeys: number | null;
}

export interface SubscriptionHoldingProjectionDependencies {
  /** Absent when no subscription contract is configured; the projection still runs. */
  statusService?: SubscriptionStatusService;
  now?: () => Date;
  logger?: AppLogger;
}

/**
 * Projects on-chain holding changes into `key_subscriptions` and keeps the
 * entitlement cache in step with them (issue #895).
 *
 * Order of operations for one `holding_changed` event:
 *
 *   1. In one transaction, write the new balance for the wallet/key pair, but
 *      only if the event is newer, by (ledger, event id), than the one the
 *      stored balance came from. Concurrent or out-of-order deliveries
 *      therefore converge on the latest holding whatever order they commit in.
 *   2. Only after the transaction commits, evict the cached statuses the event
 *      affects: the one wallet/key pair when the event names both.
 *
 * If the projection fails, the transaction rolls back and the cache is left
 * alone: a write that did not happen must not revoke access that is still
 * valid. The error is rethrown so the event bus records the failure. If the
 * eviction itself fails (e.g. Redis is unreachable), the database is already
 * correct and the cache TTL still bounds how long the old answer survives.
 */
export class SubscriptionHoldingProjection implements ContractEventHandler {
  private readonly statusService?: SubscriptionStatusService;
  private readonly now: () => Date;
  private readonly logger: AppLogger;

  constructor(
    private readonly dataSource: DataSource,
    {
      statusService,
      now = () => new Date(),
      logger = globalLogger,
    }: SubscriptionHoldingProjectionDependencies = {}
  ) {
    this.statusService = statusService;
    this.now = now;
    this.logger = logger;
  }

  topics(): string[] {
    return [SUBSCRIPTION_EVENTS.holdingChanged, SUBSCRIPTION_EVENTS.keyHoldingChanged];
  }

  async handle(event: DecodedSorobanEvent): Promise<void> {
    const topic = normalizeTopic(event.topic);
    if (
      topic !== SUBSCRIPTION_EVENTS.holdingChanged &&
      topic !== SUBSCRIPTION_EVENTS.keyHoldingChanged
    ) {
      return;
    }
    await this.project(event);
  }

  async project(event: DecodedSorobanEvent): Promise<HoldingProjectionResult> {
    const scope = holdingInvalidationScope(event, this.logger);

    let outcome: HoldingProjectionOutcome;
    let affectedSubscriptions = 0;
    try {
      ({ outcome, affectedSubscriptions } = await this.writeHolding(event));
    } catch (error) {
      recordReliabilityMetric(HOLDING_PROJECTION_METRICS.failed);
      this.logger.error("subscription.holding_projection.failed", {
        txHash: event.txHash,
        eventId: event.id,
        ledger: event.ledger,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }

    recordReliabilityMetric(
      outcome === "superseded"
        ? HOLDING_PROJECTION_METRICS.superseded
        : HOLDING_PROJECTION_METRICS.applied
    );

    // A superseded event changes nothing, so it has nothing to invalidate.
    let invalidatedCacheKeys: number | null = 0;
    if (outcome !== "superseded" && this.statusService) {
      try {
        invalidatedCacheKeys = await this.statusService.invalidate(scope);
      } catch (error) {
        invalidatedCacheKeys = null;
        recordReliabilityMetric(HOLDING_PROJECTION_METRICS.invalidationFailed);
        this.logger.warn("subscription.entitlement.invalidation_failed", {
          txHash: event.txHash,
          scope,
          maxStalenessSeconds: this.statusService.getMaxStalenessSeconds(),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    this.logger.info("subscription.entitlement.refreshed", {
      txHash: event.txHash,
      eventId: event.id,
      ledger: event.ledger,
      outcome,
      scope,
      affectedSubscriptions,
      invalidatedCacheKeys,
    });

    return { outcome, scope, affectedSubscriptions, invalidatedCacheKeys };
  }

  private async writeHolding(
    event: DecodedSorobanEvent
  ): Promise<{ outcome: HoldingProjectionOutcome; affectedSubscriptions: number }> {
    const wallet = readHoldingEventField(event, HOLDING_EVENT_WALLET_FIELDS);
    const keyId = readHoldingEventField(event, HOLDING_EVENT_KEY_FIELDS);
    const balance = parseBalance(readHoldingEventField(event, BALANCE_FIELDS), "balance");
    const minBalance = parseBalance(
      readHoldingEventField(event, MIN_BALANCE_FIELDS),
      "min_balance"
    );
    if (!wallet || !keyId || balance === null) {
      return { outcome: "cache_only", affectedSubscriptions: 0 };
    }

    const eventId = event.id || `${event.txHash}:${event.topic}:${event.ledger}`;
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(KeySubscription);
      const existing = await repo.findOne({
        where: { wallet, keyId },
        select: { id: true },
      });
      if (!existing) return { outcome: "cache_only" as const, affectedSubscriptions: 0 };

      const set: Partial<KeySubscription> = {
        currentBalance: balance,
        holdingLedger: event.ledger,
        holdingEventId: eventId,
        holdingUpdatedAt: this.now(),
      };
      if (minBalance !== null) set.minHolding = minBalance;

      // Last writer by chain position wins, not by commit order.
      const result = await repo
        .createQueryBuilder()
        .update(KeySubscription)
        .set(set)
        .where("id = :id", { id: existing.id })
        .andWhere(
          "(holding_ledger IS NULL OR holding_ledger < :ledger OR (holding_ledger = :ledger AND holding_event_id < :eventId))",
          { ledger: event.ledger, eventId }
        )
        .execute();

      if (!result.affected) {
        this.logger.info("subscription.holding_projection.superseded", {
          subscriptionId: existing.id,
          eventId,
          ledger: event.ledger,
        });
        return { outcome: "superseded" as const, affectedSubscriptions: 0 };
      }
      return { outcome: "applied" as const, affectedSubscriptions: 1 };
    });
  }
}

/** A malformed balance fails the projection rather than writing a guess. */
function parseBalance(raw: string | null, field: string): string | null {
  if (raw === null) return null;
  let value: Decimal;
  try {
    value = new Decimal(raw);
  } catch {
    throw new Error(`Holding event ${field} is not a number.`);
  }
  if (!value.isFinite() || value.isNegative()) {
    throw new Error(`Holding event ${field} must be a non-negative number.`);
  }
  const fixed = value.toFixed(7, Decimal.ROUND_DOWN);
  if (fixed.split(".")[0].length > MAX_BALANCE_INTEGER_DIGITS) {
    throw new Error(`Holding event ${field} is out of range.`);
  }
  return fixed;
}

export function createSubscriptionHoldingProjection(
  dataSource: DataSource,
  dependencies: SubscriptionHoldingProjectionDependencies = {}
): SubscriptionHoldingProjection {
  return new SubscriptionHoldingProjection(dataSource, dependencies);
}
