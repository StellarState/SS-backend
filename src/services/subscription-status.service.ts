import Decimal from "decimal.js";

import { TtlCache } from "../lib/ttl-cache";
import {
  evaluateSubscriptionState,
  type SubscriptionGracePolicy,
  type SubscriptionState,
} from "../lib/subscription-grace-policy";
import { logger as globalLogger } from "../observability/logger";
import { recordReliabilityMetric } from "../observability/reliability-metrics";
import type { AppLogger } from "../observability/logger";
import type { DecodedSorobanEvent } from "../types/soroban.types";
import {
  normalizeTopic,
  readEventString,
  type ContractEventHandler,
} from "./contract-event-bus.service";

/**
 * Subscription status is read on every gated-content screen, and on-chain
 * holdings only change when a key is bought, sold or burned, so a short cache
 * keeps the endpoint comfortably inside its latency budget.
 */
export const SUBSCRIPTION_STATUS_CACHE_TTL_SECONDS = 30;

/**
 * Issue #895 — upper bound on how long a cached entitlement may be served
 * after the chain changed, on replicas that did not see the holding event
 * (and when an invalidation could not be delivered). Configurable through
 * SUBSCRIPTION_STATUS_CACHE_TTL_SECONDS; never more than five minutes.
 */
export const MAX_SUBSCRIPTION_STATUS_CACHE_TTL_SECONDS = 300;

export function loadSubscriptionStatusCacheTtlSeconds(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.SUBSCRIPTION_STATUS_CACHE_TTL_SECONDS?.trim();
  if (!raw) return SUBSCRIPTION_STATUS_CACHE_TTL_SECONDS;
  const value = Number(raw);
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_SUBSCRIPTION_STATUS_CACHE_TTL_SECONDS
  ) {
    throw new Error(
      `SUBSCRIPTION_STATUS_CACHE_TTL_SECONDS must be an integer between 1 and ${MAX_SUBSCRIPTION_STATUS_CACHE_TTL_SECONDS}.`
    );
  }
  return value;
}

/** Counter names (prefixed `stellarsettle_` by the metrics registry). */
export const SUBSCRIPTION_CACHE_METRICS = {
  hit: "subscription_status_cache_hits_total",
  miss: "subscription_status_cache_misses_total",
  staleRejected: "subscription_status_cache_stale_reads_rejected_total",
  staleWriteSkipped: "subscription_status_cache_stale_writes_skipped_total",
  invalidatedKeys: "subscription_status_cache_invalidated_keys_total",
  invalidations: "subscription_status_cache_invalidations_total",
} as const;

/** Which cached statuses an invalidation covers. */
export type SubscriptionInvalidationScope =
  | { kind: "wallet_key"; wallet: string; keyId: string }
  | { kind: "key"; keyId: string }
  | { kind: "all" };

/**
 * Stellar closes a ledger roughly every 5 seconds, so a day is ~17,280
 * ledgers. Used to turn a ledger-based expiry into a day count.
 */
export const LEDGERS_PER_DAY = 17_280;

export const SUBSCRIPTION_EVENTS = {
  holdingChanged: "holding_changed",
  keyHoldingChanged: "key_holding_changed",
} as const;

const SUBSCRIPTION_HOLDING_CHANGED_ARRAY_LAYOUT = {
  keyId: 0,
} as const;

/** One on-chain reading of a wallet's position in a gated key. */
export interface KeyHoldingReading {
  /** Wallet's current balance of the key, in the key's smallest unit. */
  balance: string;
  /** Balance the contract requires before access is granted. */
  minBalance: string;
  /** Ledger at which access lapses; `null` when it does not expire. */
  expiryLedger: number | null;
  /** Ledger the reading was taken at, used to measure time remaining. */
  ledger: number;
}

/**
 * Chain access boundary. Implemented over Soroban RPC in
 * `soroban-subscription-reader.ts`; declared here so the status endpoint can be
 * tested without a node.
 */
export interface SubscriptionHoldingReader {
  readHolding(input: { wallet: string; keyId: string }): Promise<KeyHoldingReading>;
}

/**
 * Access state shown to clients (issue #896). `active`, `grace` and
 * `expired` follow the shared grace policy; `insufficient_holding` means the
 * wallet holds less than the minimum, which no grace period covers.
 */
export type SubscriptionAccessState = SubscriptionState | "insufficient_holding";

export interface SubscriptionStatusView {
  wallet: string;
  keyId: string;
  subscribed: boolean;
  state: SubscriptionAccessState;
  /** When grace ends (or ended); null unless the subscription has lapsed. */
  graceEndsAt: string | null;
  balance: string;
  minBalance: string;
  expiryLedger: number | null;
  daysRemaining: number;
  ledger: number;
  checkedAt: string;
}

export interface SubscriptionStatusServiceDependencies {
  holdingReader: SubscriptionHoldingReader;
  cache?: TtlCache;
  cacheTtlSeconds?: number;
  ledgersPerDay?: number;
  now?: () => Date;
  logger?: AppLogger;
  /** Issue #896 — grace after a ledger expiry; without one, access ends at expiry. */
  gracePolicy?: SubscriptionGracePolicy;
  /** Subscription type of a wallet/key pair, selecting its grace period. */
  resolveSubscriptionType?: (input: { wallet: string; keyId: string }) => Promise<string | null>;
}

/** Size of the invalidation index (issue #774), exposed for observability. */
export interface SubscriptionCacheMetadataSize {
  /** Gated keys with at least one cached status. */
  keyIds: number;
  /** Cached status keys tracked for targeted invalidation. */
  cacheKeys: number;
}

/**
 * Read model for gated-content access.
 *
 * Access is derived from the chain, never from local state: a wallet is
 * subscribed while it holds at least the contract's minimum balance and its
 * access has not lapsed. The answer is cached briefly and evicted as soon as a
 * holding-change event lands, so a sale revokes access without waiting for the
 * TTL to expire.
 */
export class SubscriptionStatusService implements ContractEventHandler {
  private readonly holdingReader: SubscriptionHoldingReader;
  private readonly cache: TtlCache;
  private readonly cacheTtlSeconds: number;
  private readonly ledgersPerDay: number;
  private readonly now: () => Date;
  private readonly logger: AppLogger;
  private readonly gracePolicy?: SubscriptionGracePolicy;
  private readonly resolveSubscriptionType?: SubscriptionStatusServiceDependencies["resolveSubscriptionType"];
  /** Cache keys written per gated key, so an event evicts only that key. */
  private readonly cacheKeysByKeyId = new Map<string, Set<string>>();
  /** Reverse of the index, so an evicted cache key can reclaim its bookkeeping. */
  private readonly keyIdByCacheKey = new Map<string, string>();
  /**
   * Chain reads in progress. An invalidation that lands while a read is in
   * flight marks it stale, so a value read before the holding change cannot
   * be written back into the cache after the eviction (issue #895). Bounded by
   * the number of concurrent requests.
   */
  private readonly inFlightReads = new Set<{ cacheKey: string; keyId: string; stale: boolean }>();

  constructor({
    holdingReader,
    cache,
    cacheTtlSeconds = SUBSCRIPTION_STATUS_CACHE_TTL_SECONDS,
    ledgersPerDay = LEDGERS_PER_DAY,
    now = () => new Date(),
    logger = globalLogger,
    gracePolicy,
    resolveSubscriptionType,
  }: SubscriptionStatusServiceDependencies) {
    this.holdingReader = holdingReader;
    this.gracePolicy = gracePolicy;
    this.resolveSubscriptionType = resolveSubscriptionType;
    this.cacheTtlSeconds = cacheTtlSeconds;
    this.ledgersPerDay = ledgersPerDay > 0 ? ledgersPerDay : LEDGERS_PER_DAY;
    this.now = now;
    this.logger = logger;
    this.cache =
      cache ??
      new TtlCache({
        ttlSeconds: cacheTtlSeconds,
        namespace: "subscriptions",
        enabled: true,
      });
    // #774: an index entry may live no longer than the value it points at.
    // TtlCache reports expiry and capacity eviction, so bookkeeping follows the
    // cache's own bound instead of waiting for a holding-change event.
    this.cache.addEvictionListener((cacheKey) => this.forgetCacheKey(cacheKey));
  }

  /** Current size of the invalidation index; used by bound/eviction tests. */
  getCacheMetadataSize(): SubscriptionCacheMetadataSize {
    let cacheKeys = 0;
    for (const keys of this.cacheKeysByKeyId.values()) cacheKeys += keys.size;
    return { keyIds: this.cacheKeysByKeyId.size, cacheKeys };
  }

  topics(): string[] {
    return [SUBSCRIPTION_EVENTS.holdingChanged, SUBSCRIPTION_EVENTS.keyHoldingChanged];
  }

  /** Upper bound on the age of a served answer, in seconds. */
  getMaxStalenessSeconds(): number {
    return this.cacheTtlSeconds;
  }

  /** GET /subscriptions/status payload for one wallet/key pair. */
  async getStatus(input: { wallet: string; keyId: string }): Promise<SubscriptionStatusView> {
    const cacheKey = statusCacheKey(input.wallet, input.keyId);

    const cached = await this.cache.get<SubscriptionStatusView>(cacheKey);
    if (cached) {
      // Stale-read guard: a shared (Redis) entry can outlive this replica's
      // bound if it was written with a longer TTL; never serve one past it.
      const ageMs = this.now().getTime() - Date.parse(cached.checkedAt);
      if (Number.isFinite(ageMs) && ageMs <= this.cacheTtlSeconds * 1000) {
        recordReliabilityMetric(SUBSCRIPTION_CACHE_METRICS.hit);
        return cached;
      }
      recordReliabilityMetric(SUBSCRIPTION_CACHE_METRICS.staleRejected);
      await this.cache.delete(cacheKey);
    }
    recordReliabilityMetric(SUBSCRIPTION_CACHE_METRICS.miss);

    const read = { cacheKey, keyId: input.keyId, stale: false };
    this.inFlightReads.add(read);
    let view: SubscriptionStatusView;
    let changesAt: Date | null;
    try {
      const reading = await this.holdingReader.readHolding(input);
      const graceMs = await this.graceMsFor(input);
      ({ view, changesAt } = this.buildStatusView(input, reading, graceMs));
    } finally {
      this.inFlightReads.delete(read);
    }

    if (read.stale) {
      // The holding changed while this read was in flight: answer the caller,
      // but do not cache a value that may predate the change.
      recordReliabilityMetric(SUBSCRIPTION_CACHE_METRICS.staleWriteSkipped);
      return view;
    }

    // Never serve a cached answer past the moment access changes (grace start or end).
    let ttlSeconds = this.cacheTtlSeconds;
    if (changesAt) {
      const secondsLeft = Math.ceil((changesAt.getTime() - this.now().getTime()) / 1000);
      ttlSeconds = Math.max(1, Math.min(ttlSeconds, secondsLeft));
    }
    await this.cache.set(cacheKey, view, ttlSeconds);
    this.rememberCacheKey(input.keyId, cacheKey);
    return view;
  }

  /**
   * Evicts the cached statuses an invalidation covers and returns how many
   * were dropped. Reads in flight for the same scope are marked stale first,
   * so they cannot repopulate the cache with a pre-change value.
   */
  async invalidate(scope: SubscriptionInvalidationScope): Promise<number> {
    for (const read of this.inFlightReads) {
      if (
        scope.kind === "all" ||
        (scope.kind === "key" && read.keyId === scope.keyId) ||
        (scope.kind === "wallet_key" && read.cacheKey === statusCacheKey(scope.wallet, scope.keyId))
      ) {
        read.stale = true;
      }
    }

    let keys: string[];
    if (scope.kind === "all") {
      keys = [...this.keyIdByCacheKey.keys()];
    } else if (scope.kind === "key") {
      keys = [...(this.cacheKeysByKeyId.get(scope.keyId) ?? [])];
    } else {
      // Deleted even when this replica never cached it: a shared Redis entry
      // written by another replica must go too.
      keys = [statusCacheKey(scope.wallet, scope.keyId)];
    }

    for (const key of keys) {
      this.forgetCacheKey(key);
      await this.cache.delete(key);
    }
    recordReliabilityMetric(SUBSCRIPTION_CACHE_METRICS.invalidations);
    recordReliabilityMetric(SUBSCRIPTION_CACHE_METRICS.invalidatedKeys, keys.length);
    return keys.length;
  }

  /** Drops every cached status for one gated key. */
  async invalidateKey(keyId: string): Promise<void> {
    await this.invalidate({ kind: "key", keyId });
  }

  /**
   * Evicts the cached status of the wallet named by a holding-change event, so
   * a buy or a sale takes effect on the next read.
   */
  async handle(event: DecodedSorobanEvent): Promise<void> {
    const topic = normalizeTopic(event.topic);
    if (
      topic !== SUBSCRIPTION_EVENTS.holdingChanged &&
      topic !== SUBSCRIPTION_EVENTS.keyHoldingChanged
    ) {
      return;
    }

    await this.invalidate(holdingInvalidationScope(event, this.logger));
  }

  /** Drops every cached subscription status. */
  async invalidateAll(): Promise<void> {
    await this.invalidate({ kind: "all" });
  }

  private async graceMsFor(input: { wallet: string; keyId: string }): Promise<number> {
    if (!this.gracePolicy) return 0;
    let type: string | null = null;
    if (this.resolveSubscriptionType) {
      try {
        type = await this.resolveSubscriptionType(input);
      } catch (error) {
        this.logger.warn("Could not resolve subscription type; using the default grace period", {
          keyId: input.keyId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return this.gracePolicy.graceMsFor(type);
  }

  private buildStatusView(
    input: { wallet: string; keyId: string },
    reading: KeyHoldingReading,
    graceMs: number
  ): { view: SubscriptionStatusView; changesAt: Date | null } {
    const balance = this.toDecimal(reading.balance);
    const minBalance = this.toDecimal(reading.minBalance);
    const holdsMinimum = balance.gte(minBalance);

    const expiryLedger = Number.isFinite(reading.expiryLedger as number)
      ? (reading.expiryLedger as number)
      : null;
    const ledger = Number.isFinite(reading.ledger) ? reading.ledger : 0;

    // Holding the minimum is necessary but not sufficient: an access that has
    // lapsed reads as unsubscribed once its grace period (issue #896) is over.
    // The ledger distance is turned into time so the shared state rule applies.
    const now = this.now();
    const msPerLedger = (24 * 60 * 60 * 1000) / this.ledgersPerDay;
    const expiresAt =
      expiryLedger === null
        ? null
        : new Date(now.getTime() + (expiryLedger - ledger) * msPerLedger);
    const evaluation = evaluateSubscriptionState({ expiresAt, now, graceMs });
    const subscribed = holdsMinimum && evaluation.accessGranted;
    const state: SubscriptionAccessState = holdsMinimum ? evaluation.state : "insufficient_holding";
    const changesAt =
      evaluation.state === "active"
        ? expiresAt
        : evaluation.state === "grace"
          ? evaluation.graceEndsAt
          : null;

    const daysRemaining =
      subscribed && expiryLedger !== null && expiryLedger > ledger
        ? Math.ceil((expiryLedger - ledger) / this.ledgersPerDay)
        : 0;

    return {
      view: {
        wallet: input.wallet,
        keyId: input.keyId,
        subscribed,
        state,
        graceEndsAt:
          holdsMinimum && evaluation.graceEndsAt ? evaluation.graceEndsAt.toISOString() : null,
        balance: balance.toFixed(0),
        minBalance: minBalance.toFixed(0),
        expiryLedger,
        daysRemaining,
        ledger,
        checkedAt: now.toISOString(),
      },
      changesAt,
    };
  }

  private toDecimal(value: string | number | bigint | null | undefined): Decimal {
    try {
      if (value === null || value === undefined) return new Decimal(0);
      if (typeof value === "bigint") return new Decimal(value.toString());
      if (typeof value === "number")
        return Number.isFinite(value) ? new Decimal(value) : new Decimal(0);
      return new Decimal(String(value).trim() || "0");
    } catch {
      return new Decimal(0);
    }
  }

  private rememberCacheKey(keyId: string, key: string): void {
    if (!this.cache.isEnabled()) return;
    const keys = this.cacheKeysByKeyId.get(keyId) ?? new Set<string>();
    keys.add(key);
    this.cacheKeysByKeyId.set(keyId, keys);
    this.keyIdByCacheKey.set(key, keyId);
  }

  /** Reclaims index entries for a cache value that expired or was evicted. */
  private forgetCacheKey(key: string): void {
    const keyId = this.keyIdByCacheKey.get(key);
    if (keyId === undefined) return;
    this.keyIdByCacheKey.delete(key);
    const keys = this.cacheKeysByKeyId.get(keyId);
    if (!keys) return;
    keys.delete(key);
    if (keys.size === 0) this.cacheKeysByKeyId.delete(keyId);
  }
}

export function statusCacheKey(wallet: string, keyId: string): string {
  return `status:${wallet}:${keyId}`;
}

export const HOLDING_EVENT_WALLET_FIELDS = [
  "wallet",
  "holder",
  "owner",
  "account",
  "subscriber",
  "address",
];
export const HOLDING_EVENT_KEY_FIELDS = ["key_id", "keyId", "key_address", "keyAddress", "key"];

/**
 * Reads a named field from a holding event's map data. Positional (array)
 * payloads are not trusted here: `readEventString` resolves every non-numeric
 * name to index 0, which would read the same value as both wallet and key.
 */
export function readHoldingEventField(event: DecodedSorobanEvent, keys: string[]): string | null {
  const data = event.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  return readEventString(event, keys);
}

/**
 * The narrowest invalidation a holding-change event allows: the one wallet
 * and key it names, every wallet of the key when only the key is known, and
 * everything when the event cannot be scoped at all, rather than leave a
 * revoked access cached for the full TTL.
 */
export function holdingInvalidationScope(
  event: DecodedSorobanEvent,
  logger: AppLogger = globalLogger
): SubscriptionInvalidationScope {
  const keyId = readHoldingEventField(event, HOLDING_EVENT_KEY_FIELDS);
  const wallet = readHoldingEventField(event, HOLDING_EVENT_WALLET_FIELDS);
  if (keyId && wallet) return { kind: "wallet_key", wallet, keyId };
  if (keyId) return { kind: "key", keyId };
  logger.warn("Holding change event without a key id; clearing all cached statuses", {
    txHash: event.txHash,
    topic: event.topic,
  });
  return { kind: "all" };
}

export function createSubscriptionStatusService(
  dependencies: SubscriptionStatusServiceDependencies
): SubscriptionStatusService {
  return new SubscriptionStatusService(dependencies);
}
