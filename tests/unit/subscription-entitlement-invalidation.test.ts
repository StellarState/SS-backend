import "reflect-metadata";
import { DataSource, getMetadataArgsStorage } from "typeorm";

import { KeySubscription } from "../../src/models/KeySubscription.model";
import { TtlCache } from "../../src/lib/ttl-cache";
import { ContractEventBus } from "../../src/services/contract-event-bus.service";
import {
  SUBSCRIPTION_CACHE_METRICS,
  SubscriptionStatusService,
  loadSubscriptionStatusCacheTtlSeconds,
  type KeyHoldingReading,
} from "../../src/services/subscription-status.service";
import {
  HOLDING_PROJECTION_METRICS,
  SubscriptionHoldingProjection,
} from "../../src/services/subscription-holding-projection.service";
import { setReliabilityMetricsRegistry } from "../../src/observability/reliability-metrics";
import type { MetricsRegistry } from "../../src/observability/metrics";
import type { AppLogger } from "../../src/observability/logger";
import type { DecodedSorobanEvent } from "../../src/types/soroban.types";

/**
 * Issue #895 — entitlement cache invalidation on holding changes, against a
 * real TypeORM repository on in-memory SQLite and the real TTL cache.
 */

for (const column of getMetadataArgsStorage().columns) {
  if (column.target === KeySubscription && column.options.type === "timestamptz") {
    column.options.type = "datetime" as typeof column.options.type;
  }
}

const KEY = "CKEYGATED00000000000000000000000000000000000000000000000000AA";
const OTHER_KEY = "CKEYOTHER00000000000000000000000000000000000000000000000000AA";
const ALICE = "GALICE0000000000000000000000000000000000000000000000000000AA";
const BOB = "GBOB000000000000000000000000000000000000000000000000000000AA";
const TTL_SECONDS = 30;

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as unknown as AppLogger;

let clockMs: number;
let dataSource: DataSource;
let counters: Map<string, number>;
/** On-chain balance per wallet:key, as the holding reader sees it. */
let chain: Map<string, string>;
let reads: string[];
let cache: TtlCache;
let status: SubscriptionStatusService;
let projection: SubscriptionHoldingProjection;

function spyOnChainRead() {
  const reader = (
    status as unknown as { holdingReader: { readHolding: () => Promise<KeyHoldingReading> } }
  ).holdingReader;
  return jest.spyOn(reader, "readHolding");
}

function counter(name: string): number {
  return counters.get(`stellarsettle_${name}`) ?? 0;
}

function holdingEvent(
  data: unknown,
  overrides: Partial<DecodedSorobanEvent> = {}
): DecodedSorobanEvent {
  return {
    id: "0000001000-0000000001",
    contractId: KEY,
    ledger: 1000,
    ledgerClosedAt: new Date(clockMs).toISOString(),
    txHash: "tx-1",
    topic: "holding_changed",
    topics: [],
    data,
    inSuccessfulContractCall: true,
    ...overrides,
  };
}

async function seedSubscription(
  wallet: string,
  keyId = KEY,
  balance = "100"
): Promise<KeySubscription> {
  const repo = dataSource.getRepository(KeySubscription);
  return repo.save(repo.create({ wallet, keyId, minHolding: "10", currentBalance: balance }));
}

async function storedBalance(wallet: string, keyId = KEY): Promise<string | null> {
  const row = await dataSource.getRepository(KeySubscription).findOneByOrFail({ wallet, keyId });
  return row.currentBalance === null ? null : Number(row.currentBalance).toString();
}

beforeEach(async () => {
  clockMs = Date.parse("2026-12-19T10:00:00.000Z");
  counters = new Map();
  setReliabilityMetricsRegistry({
    addCounter: (name: string, count: number) =>
      counters.set(name, (counters.get(name) ?? 0) + count),
  } as unknown as MetricsRegistry);

  dataSource = new DataSource({
    type: "sqlite",
    database: ":memory:",
    entities: [KeySubscription],
    synchronize: true,
    logging: false,
  });
  await dataSource.initialize();

  chain = new Map();
  reads = [];
  cache = new TtlCache({
    ttlSeconds: TTL_SECONDS,
    namespace: "test-entitlements",
    enabled: true,
    now: () => clockMs,
    sweepIntervalMs: 0,
  });
  status = new SubscriptionStatusService({
    holdingReader: {
      readHolding: async ({ wallet, keyId }): Promise<KeyHoldingReading> => {
        reads.push(`${wallet}:${keyId}`);
        return {
          balance: chain.get(`${wallet}:${keyId}`) ?? "0",
          minBalance: "10",
          expiryLedger: null,
          ledger: 1,
        };
      },
    },
    cache,
    cacheTtlSeconds: TTL_SECONDS,
    now: () => new Date(clockMs),
    logger: silentLogger,
  });
  projection = new SubscriptionHoldingProjection(dataSource, {
    statusService: status,
    now: () => new Date(clockMs),
    logger: silentLogger,
  });
});

afterEach(async () => {
  setReliabilityMetricsRegistry(undefined);
  jest.restoreAllMocks();
  await dataSource.destroy();
});

describe("entitlement changes are visible within the configured bound", () => {
  it("revokes cached access as soon as a sale is projected", async () => {
    await seedSubscription(ALICE);
    chain.set(`${ALICE}:${KEY}`, "100");
    expect((await status.getStatus({ wallet: ALICE, keyId: KEY })).subscribed).toBe(true);

    // Alice sells; the indexer projects the holding change.
    chain.set(`${ALICE}:${KEY}`, "0");
    const result = await projection.project(
      holdingEvent({ wallet: ALICE, key_id: KEY, balance: "0" })
    );

    expect(result).toMatchObject({
      outcome: "applied",
      affectedSubscriptions: 1,
      invalidatedCacheKeys: 1,
    });
    expect(await storedBalance(ALICE)).toBe("0");
    expect((await status.getStatus({ wallet: ALICE, keyId: KEY })).subscribed).toBe(false);
  });

  it("grants access as soon as a purchase is projected, even with no subscription row", async () => {
    expect((await status.getStatus({ wallet: BOB, keyId: KEY })).subscribed).toBe(false);
    chain.set(`${BOB}:${KEY}`, "50");
    const result = await projection.project(
      holdingEvent({ wallet: BOB, key_id: KEY, balance: "50" })
    );

    expect(result.outcome).toBe("cache_only");
    expect((await status.getStatus({ wallet: BOB, keyId: KEY })).subscribed).toBe(true);
  });

  it("serves no answer older than the TTL when no event arrives (e.g. another replica)", async () => {
    chain.set(`${ALICE}:${KEY}`, "100");
    await status.getStatus({ wallet: ALICE, keyId: KEY });
    chain.set(`${ALICE}:${KEY}`, "0");

    clockMs += TTL_SECONDS * 1000;
    expect((await status.getStatus({ wallet: ALICE, keyId: KEY })).subscribed).toBe(true);
    clockMs += 1;
    expect((await status.getStatus({ wallet: ALICE, keyId: KEY })).subscribed).toBe(false);
    expect(status.getMaxStalenessSeconds()).toBe(TTL_SECONDS);
  });

  it("rejects a shared cache entry older than this replica's bound", async () => {
    chain.set(`${ALICE}:${KEY}`, "0");
    // Written by a replica configured with a longer TTL.
    await cache.set(
      `status:${ALICE}:${KEY}`,
      {
        wallet: ALICE,
        keyId: KEY,
        subscribed: true,
        checkedAt: new Date(clockMs - (TTL_SECONDS + 5) * 1000).toISOString(),
      },
      300
    );

    expect((await status.getStatus({ wallet: ALICE, keyId: KEY })).subscribed).toBe(false);
    expect(counter(SUBSCRIPTION_CACHE_METRICS.staleRejected)).toBe(1);
  });

  it("loads the bound from the environment within limits", () => {
    expect(loadSubscriptionStatusCacheTtlSeconds({})).toBe(30);
    expect(
      loadSubscriptionStatusCacheTtlSeconds({ SUBSCRIPTION_STATUS_CACHE_TTL_SECONDS: "5" })
    ).toBe(5);
    for (const bad of ["0", "301", "1.5", "soon"]) {
      expect(() =>
        loadSubscriptionStatusCacheTtlSeconds({ SUBSCRIPTION_STATUS_CACHE_TTL_SECONDS: bad })
      ).toThrow();
    }
  });
});

describe("affected cache keys", () => {
  beforeEach(async () => {
    for (const [wallet, keyId] of [
      [ALICE, KEY],
      [BOB, KEY],
      [ALICE, OTHER_KEY],
    ]) {
      chain.set(`${wallet}:${keyId}`, "100");
      await status.getStatus({ wallet, keyId });
    }
    reads.length = 0;
  });

  async function rereadAll(): Promise<string[]> {
    for (const [wallet, keyId] of [
      [ALICE, KEY],
      [BOB, KEY],
      [ALICE, OTHER_KEY],
    ]) {
      await status.getStatus({ wallet, keyId });
    }
    return [...reads];
  }

  it("evicts only the wallet and key the event names", async () => {
    await projection.project(holdingEvent({ holder: ALICE, key_id: KEY, balance: "1" }));
    expect(await rereadAll()).toEqual([`${ALICE}:${KEY}`]);
  });

  it("evicts every wallet of the key when the event names no wallet", async () => {
    await projection.project(holdingEvent({ key_id: KEY }));
    expect(await rereadAll()).toEqual([`${ALICE}:${KEY}`, `${BOB}:${KEY}`]);
  });

  it("evicts everything when the event cannot be scoped", async () => {
    await projection.project(holdingEvent([ALICE, KEY, "1"]));
    expect((await rereadAll()).sort()).toEqual(
      [`${ALICE}:${KEY}`, `${BOB}:${KEY}`, `${ALICE}:${OTHER_KEY}`].sort()
    );
  });

  it("publishes refresh metrics", async () => {
    await projection.project(holdingEvent({ wallet: ALICE, key_id: KEY }));
    await rereadAll();
    expect(counter(SUBSCRIPTION_CACHE_METRICS.invalidations)).toBe(1);
    expect(counter(SUBSCRIPTION_CACHE_METRICS.invalidatedKeys)).toBe(1);
    expect(counter(SUBSCRIPTION_CACHE_METRICS.miss)).toBe(3 + 1);
    expect(counter(SUBSCRIPTION_CACHE_METRICS.hit)).toBe(2);
    expect(counter(HOLDING_PROJECTION_METRICS.applied)).toBe(1);
  });
});

describe("failed projections do not invalidate valid access", () => {
  beforeEach(async () => {
    await seedSubscription(ALICE);
    chain.set(`${ALICE}:${KEY}`, "100");
    await status.getStatus({ wallet: ALICE, keyId: KEY });
    reads.length = 0;
    // The chain read would now disagree, so any eviction would show up.
    chain.set(`${ALICE}:${KEY}`, "0");
  });

  it("keeps the cache and the stored balance when the write fails", async () => {
    jest.spyOn(dataSource, "transaction").mockRejectedValueOnce(new Error("connection reset"));

    await expect(
      projection.project(holdingEvent({ wallet: ALICE, key_id: KEY, balance: "0" }))
    ).rejects.toThrow("connection reset");

    expect(await storedBalance(ALICE)).toBe("100");
    expect((await status.getStatus({ wallet: ALICE, keyId: KEY })).subscribed).toBe(true);
    expect(reads).toEqual([]);
    expect(counter(HOLDING_PROJECTION_METRICS.failed)).toBe(1);
    expect(counter(SUBSCRIPTION_CACHE_METRICS.invalidations)).toBe(0);
  });

  it("rolls back and keeps the cache when the update fails inside the transaction", async () => {
    const realTransaction = dataSource.transaction.bind(dataSource) as (
      run: (manager: unknown) => Promise<unknown>
    ) => Promise<unknown>;
    jest.spyOn(dataSource, "transaction").mockImplementationOnce((async (
      run: (m: unknown) => Promise<unknown>
    ) =>
      realTransaction(async (manager) => {
        await run(manager);
        throw new Error("commit failed");
      })) as never);

    await expect(
      projection.project(holdingEvent({ wallet: ALICE, key_id: KEY, balance: "0" }))
    ).rejects.toThrow("commit failed");

    expect(await storedBalance(ALICE)).toBe("100");
    expect((await status.getStatus({ wallet: ALICE, keyId: KEY })).subscribed).toBe(true);
  });

  it("rejects a malformed balance without writing or evicting", async () => {
    await expect(
      projection.project(holdingEvent({ wallet: ALICE, key_id: KEY, balance: "-5" }))
    ).rejects.toThrow(/non-negative/);
    expect(await storedBalance(ALICE)).toBe("100");
    expect((await status.getStatus({ wallet: ALICE, keyId: KEY })).subscribed).toBe(true);
  });

  it("keeps access when the event bus isolates a failing projection", async () => {
    jest.spyOn(dataSource, "transaction").mockRejectedValueOnce(new Error("db down"));
    const bus = new ContractEventBus({ handlers: [projection], logger: silentLogger });

    expect(await bus.dispatch(holdingEvent({ wallet: ALICE, key_id: KEY, balance: "0" }))).toBe(0);
    expect((await status.getStatus({ wallet: ALICE, keyId: KEY })).subscribed).toBe(true);
  });

  it("keeps the committed balance when only the cache eviction fails", async () => {
    jest.spyOn(cache, "delete").mockRejectedValueOnce(new Error("redis unavailable"));
    const result = await projection.project(
      holdingEvent({ wallet: ALICE, key_id: KEY, balance: "0" })
    );

    expect(result).toMatchObject({ outcome: "applied", invalidatedCacheKeys: null });
    expect(await storedBalance(ALICE)).toBe("0");
    expect(counter(HOLDING_PROJECTION_METRICS.invalidationFailed)).toBe(1);
  });
});

describe("concurrent holding updates converge", () => {
  const at = (ledger: number, balance: string, index = 1) =>
    holdingEvent(
      { wallet: ALICE, key_id: KEY, balance },
      {
        ledger,
        id: `${String(ledger).padStart(10, "0")}-${String(index).padStart(10, "0")}`,
        txHash: `tx-${ledger}-${index}`,
      }
    );

  beforeEach(async () => {
    await seedSubscription(ALICE, KEY, "0");
  });

  it("keeps the newest holding when an older event arrives late", async () => {
    expect((await projection.project(at(1002, "30"))).outcome).toBe("applied");
    expect((await projection.project(at(1001, "70"))).outcome).toBe("superseded");
    expect(await storedBalance(ALICE)).toBe("30");
    expect(counter(HOLDING_PROJECTION_METRICS.superseded)).toBe(1);
  });

  it("orders events within one ledger by event id", async () => {
    await projection.project(at(1000, "20", 2));
    await projection.project(at(1000, "10", 1));
    expect(await storedBalance(ALICE)).toBe("20");
  });

  it("is idempotent when an event is replayed", async () => {
    await projection.project(at(1000, "20"));
    expect((await projection.project(at(1000, "20"))).outcome).toBe("superseded");
    expect(await storedBalance(ALICE)).toBe("20");
  });

  // SQLite serialises transactions, so delivery order is what varies here;
  // truly concurrent commits are covered on PostgreSQL in
  // tests/integration/subscription-holding-projection.integration.test.ts.
  it.each([
    ["in ledger order", [1, 2, 3, 4, 5]],
    ["in reverse order", [5, 4, 3, 2, 1]],
    ["shuffled", [3, 5, 1, 4, 2]],
  ])("ends on the latest balance when updates are delivered %s", async (_label, order) => {
    for (const n of order) await projection.project(at(1000 + n, String(n * 10)));
    const row = await dataSource
      .getRepository(KeySubscription)
      .findOneByOrFail({ wallet: ALICE, keyId: KEY });
    expect(Number(row.currentBalance)).toBe(50);
    expect(row.holdingLedger).toBe(1005);
  });

  it("does not cache a chain read that was in flight when the holding changed", async () => {
    chain.set(`${ALICE}:${KEY}`, "100");
    let releaseRead: () => void = () => undefined;
    const readStarted = new Promise<void>((started) => {
      spyOnChainRead().mockImplementationOnce(
        () =>
          new Promise<KeyHoldingReading>((resolve) => {
            started();
            // Resolves with the pre-sale balance after the sale is projected.
            releaseRead = () =>
              resolve({ balance: "100", minBalance: "10", expiryLedger: null, ledger: 1 });
          })
      );
    });

    const pending = status.getStatus({ wallet: ALICE, keyId: KEY });
    await readStarted;
    chain.set(`${ALICE}:${KEY}`, "0");
    await projection.project(at(1001, "0"));
    releaseRead();

    // The in-flight caller gets the answer it read...
    expect((await pending).subscribed).toBe(true);
    // ...but it was not cached, so the next read sees the sale.
    expect((await status.getStatus({ wallet: ALICE, keyId: KEY })).subscribed).toBe(false);
    expect(counter(SUBSCRIPTION_CACHE_METRICS.staleWriteSkipped)).toBe(1);
  });

  it("still caches an in-flight read for a different wallet", async () => {
    chain.set(`${BOB}:${KEY}`, "100");
    let releaseRead: () => void = () => undefined;
    const readStarted = new Promise<void>((started) => {
      spyOnChainRead().mockImplementationOnce(
        () =>
          new Promise<KeyHoldingReading>((resolve) => {
            started();
            releaseRead = () =>
              resolve({ balance: "100", minBalance: "10", expiryLedger: null, ledger: 1 });
          })
      );
    });
    const pending = status.getStatus({ wallet: BOB, keyId: KEY });
    await readStarted;
    await projection.project(at(1001, "0"));
    releaseRead();
    await pending;

    reads.length = 0;
    await status.getStatus({ wallet: BOB, keyId: KEY });
    expect(reads).toEqual([]);
  });
});
