import "reflect-metadata";
import express from "express";
import request from "supertest";
import { DataSource, SelectQueryBuilder, getMetadataArgsStorage } from "typeorm";

import { KeySubscription } from "../../src/models/KeySubscription.model";
import {
  ABSOLUTE_MAX_GRACE_HOURS,
  SubscriptionGracePolicy,
  SubscriptionGracePolicyError,
  evaluateSubscriptionState,
  loadSubscriptionGracePolicy,
} from "../../src/lib/subscription-grace-policy";
import { SubscriptionLifecycleService } from "../../src/services/subscription-lifecycle.service";
import {
  loadSubscriptionGraceSweepIntervalMs,
  scheduleSubscriptionGraceJob,
} from "../../src/workers/subscription-grace.worker";
import {
  LEDGERS_PER_DAY,
  createSubscriptionStatusService,
  type KeyHoldingReading,
} from "../../src/services/subscription-status.service";
import { createSubscriptionsRouter } from "../../src/routes/subscriptions.routes";
import { TtlCache } from "../../src/lib/ttl-cache";
import type { AppLogger } from "../../src/observability/logger";
import type { DecodedSorobanEvent } from "../../src/types/soroban.types";

/**
 * Issue #896 — subscription grace-period policy.
 *
 * Lifecycle tests run against real TypeORM repositories on in-memory SQLite,
 * so every transition goes through the same conditional UPDATEs as Postgres.
 */

// SQLite has no timestamptz.
for (const column of getMetadataArgsStorage().columns) {
  if (column.target === KeySubscription && column.options.type === "timestamptz") {
    column.options.type = "datetime" as typeof column.options.type;
  }
}

const HOUR = 60 * 60 * 1000;
const T0 = new Date("2026-12-01T12:00:00.000Z");
const WALLET = "GHOLDER00000000000000000000000000000000000000000000000000000AA";
const KEY_ID = "CKEYGATED00000000000000000000000000000000000000000000000000AA";

function at(hoursFromT0: number): Date {
  return new Date(T0.getTime() + hoursFromT0 * HOUR);
}

function recordingLogger() {
  const entries: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = [];
  const log = (level: string) => (message: string, meta?: Record<string, unknown>) => {
    entries.push({ level, message, meta });
  };
  const logger = {
    info: log("info"),
    warn: log("warn"),
    error: log("error"),
    debug: log("debug"),
  } as unknown as AppLogger;
  return {
    logger,
    entries,
    messages: (message: string) => entries.filter((entry) => entry.message === message),
  };
}

function policy(overrides: Partial<ConstructorParameters<typeof SubscriptionGracePolicy>[0]> = {}) {
  return new SubscriptionGracePolicy({
    defaultGraceHours: 24,
    graceHoursByType: { vip: 72, trial: 0 },
    minGraceHours: 0,
    maxGraceHours: 168,
    ...overrides,
  });
}

describe("grace policy configuration", () => {
  it("selects the grace period per subscription type, falling back to the default", () => {
    const p = policy();
    expect(p.graceMsFor("vip")).toBe(72 * HOUR);
    expect(p.graceMsFor(" VIP ")).toBe(72 * HOUR);
    expect(p.graceMsFor("trial")).toBe(0);
    expect(p.graceMsFor("unknown")).toBe(24 * HOUR);
    expect(p.graceMsFor(null)).toBe(24 * HOUR);
  });

  it("does not treat inherited object keys as subscription types", () => {
    expect(policy().graceMsFor("constructor")).toBe(24 * HOUR);
  });

  it("loads per-type settings from the environment", () => {
    const p = loadSubscriptionGracePolicy({
      SUBSCRIPTION_GRACE_PERIOD_HOURS: "12",
      SUBSCRIPTION_GRACE_PERIOD_HOURS_BY_TYPE: '{"vip":48}',
      SUBSCRIPTION_GRACE_PERIOD_MIN_HOURS: "1",
      SUBSCRIPTION_GRACE_PERIOD_MAX_HOURS: "72",
    });
    expect(p.describe()).toEqual({
      defaultGraceHours: 12,
      graceHoursByType: { vip: 48 },
      minGraceHours: 1,
      maxGraceHours: 72,
    });
  });

  it("defaults to no grace, which keeps the pre-#896 behaviour", () => {
    expect(loadSubscriptionGracePolicy({}).graceMsFor("anything")).toBe(0);
  });

  it.each([
    ["a type above the maximum", { SUBSCRIPTION_GRACE_PERIOD_HOURS_BY_TYPE: '{"vip":200}' }],
    [
      "a type below the minimum",
      {
        SUBSCRIPTION_GRACE_PERIOD_MIN_HOURS: "2",
        SUBSCRIPTION_GRACE_PERIOD_HOURS: "2",
        SUBSCRIPTION_GRACE_PERIOD_HOURS_BY_TYPE: '{"trial":1}',
      },
    ],
    ["a default above the maximum", { SUBSCRIPTION_GRACE_PERIOD_HOURS: "169" }],
    ["a default below the minimum", { SUBSCRIPTION_GRACE_PERIOD_MIN_HOURS: "4" }],
    [
      "a maximum above the absolute cap",
      { SUBSCRIPTION_GRACE_PERIOD_MAX_HOURS: String(ABSOLUTE_MAX_GRACE_HOURS + 1) },
    ],
    [
      "a minimum above the maximum",
      { SUBSCRIPTION_GRACE_PERIOD_MIN_HOURS: "10", SUBSCRIPTION_GRACE_PERIOD_MAX_HOURS: "5" },
    ],
    ["negative hours", { SUBSCRIPTION_GRACE_PERIOD_HOURS: "-1" }],
    ["non-numeric hours", { SUBSCRIPTION_GRACE_PERIOD_HOURS: "a day" }],
    ["malformed JSON", { SUBSCRIPTION_GRACE_PERIOD_HOURS_BY_TYPE: "{vip:1" }],
    ["a JSON array", { SUBSCRIPTION_GRACE_PERIOD_HOURS_BY_TYPE: "[1]" }],
    ["a non-number type value", { SUBSCRIPTION_GRACE_PERIOD_HOURS_BY_TYPE: '{"vip":"24"}' }],
    ["an invalid type name", { SUBSCRIPTION_GRACE_PERIOD_HOURS_BY_TYPE: '{"VIP Pass":24}' }],
  ])("rejects %s instead of clamping it", (_label, env) => {
    expect(() => loadSubscriptionGracePolicy(env)).toThrow(SubscriptionGracePolicyError);
  });

  it("rejects a sweep interval under one second", () => {
    expect(loadSubscriptionGraceSweepIntervalMs({})).toBe(60_000);
    expect(
      loadSubscriptionGraceSweepIntervalMs({ SUBSCRIPTION_GRACE_SWEEP_INTERVAL_MS: "5000" })
    ).toBe(5000);
    expect(() =>
      loadSubscriptionGraceSweepIntervalMs({ SUBSCRIPTION_GRACE_SWEEP_INTERVAL_MS: "10" })
    ).toThrow();
  });
});

describe("evaluateSubscriptionState", () => {
  const expiresAt = T0;
  const graceMs = 24 * HOUR;

  it.each([
    ["before expiry", -1, "active", true],
    ["exactly at expiry", 0, "grace", true],
    ["inside grace", 23, "grace", true],
    ["exactly at grace end", 24, "expired", false],
    ["after grace", 100, "expired", false],
  ])("%s", (_label, hours, state, accessGranted) => {
    expect(
      evaluateSubscriptionState({ expiresAt, now: at(hours as number), graceMs })
    ).toMatchObject({
      state,
      accessGranted,
    });
  });

  it("expires at the expiry instant when grace is zero", () => {
    expect(evaluateSubscriptionState({ expiresAt, now: T0, graceMs: 0 }).state).toBe("expired");
  });

  it("never lapses without an expiry", () => {
    expect(evaluateSubscriptionState({ expiresAt: null, now: at(10_000), graceMs: 0 })).toEqual({
      state: "active",
      accessGranted: true,
      graceEndsAt: null,
    });
  });
});

describe("SubscriptionLifecycleService", () => {
  let dataSource: DataSource;
  let now: Date;
  let log: ReturnType<typeof recordingLogger>;

  /** A fresh service instance stands in for a freshly started process. */
  function startProcess(p: SubscriptionGracePolicy = policy()) {
    return new SubscriptionLifecycleService(dataSource, {
      policy: p,
      now: () => now,
      logger: log.logger,
      batchSize: 2,
    });
  }

  async function seed(overrides: Partial<KeySubscription> = {}): Promise<KeySubscription> {
    const repo = dataSource.getRepository(KeySubscription);
    return repo.save(
      repo.create({
        wallet: WALLET,
        keyId: KEY_ID,
        minHolding: "1",
        expiryDate: T0,
        subscriptionType: "default",
        ...overrides,
      })
    );
  }

  async function reload(id: string): Promise<KeySubscription> {
    return dataSource.getRepository(KeySubscription).findOneByOrFail({ id });
  }

  beforeEach(async () => {
    dataSource = new DataSource({
      type: "sqlite",
      database: ":memory:",
      entities: [KeySubscription],
      synchronize: true,
      logging: false,
    });
    await dataSource.initialize();
    now = at(-1);
    log = recordingLogger();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await dataSource.destroy();
  });

  it("leaves subscriptions alone until they lapse", async () => {
    const sub = await seed();
    expect(await startProcess().sweep()).toMatchObject({ enteredGrace: 0, expired: 0 });
    expect(await reload(sub.id)).toMatchObject({ status: "active", isActive: true });
  });

  it("moves a lapsed subscription into grace without removing access, and logs it", async () => {
    const sub = await seed();
    now = at(1);
    expect(await startProcess().sweep()).toMatchObject({ enteredGrace: 1, expired: 0 });

    const row = await reload(sub.id);
    expect(row).toMatchObject({ status: "grace", isActive: true, expiredAt: null });
    expect(row.graceEndsAt?.toISOString()).toBe(at(24).toISOString());
    expect(log.messages("subscription.grace.started")).toHaveLength(1);
    expect(log.messages("subscription.grace.started")[0].meta).toMatchObject({
      subscriptionId: sub.id,
      subscriptionType: "default",
      graceEndsAt: at(24).toISOString(),
    });
  });

  it("uses the grace period configured for the subscription type", async () => {
    const vip = await seed({ subscriptionType: "vip" });
    const trial = await seed({ wallet: "GTRIAL", subscriptionType: "trial" });
    now = at(1);
    await startProcess().sweep();

    expect((await reload(vip.id)).graceEndsAt?.toISOString()).toBe(at(72).toISOString());
    // A zero-grace type loses access as soon as it lapses.
    expect(await reload(trial.id)).toMatchObject({ status: "expired", isActive: false });
  });

  it("removes access when grace runs out, changing status and access together", async () => {
    const sub = await seed();
    now = at(1);
    const service = startProcess();
    await service.sweep();

    now = at(24);
    expect(await service.sweep()).toMatchObject({ expired: 1 });
    const row = await reload(sub.id);
    expect(row).toMatchObject({ status: "expired", isActive: false });
    expect(row.expiredAt?.toISOString()).toBe(at(24).toISOString());
    expect(log.messages("subscription.grace.expired")[0].meta).toMatchObject({
      subscriptionId: sub.id,
      from: "grace",
      lateByMs: 0,
    });
  });

  it("never leaves a row whose status and access disagree", async () => {
    for (let i = 0; i < 5; i += 1) {
      await seed({
        wallet: `GW${i}`,
        expiryDate: at(i * 10),
        subscriptionType: i % 2 ? "vip" : "default",
      });
    }
    const service = startProcess();
    for (const hours of [1, 15, 30, 60, 100, 200]) {
      now = at(hours);
      await service.sweep();
      const rows = await dataSource.getRepository(KeySubscription).find();
      for (const row of rows) {
        expect(row.isActive).toBe(row.status !== "expired");
        expect(service.describe(row, now).state).toBe(row.status);
      }
    }
  });

  it("applies each transition once when replicas sweep at the same time", async () => {
    await seed();
    await seed({ wallet: "GSECOND" });
    now = at(30);
    const results = await Promise.all([
      startProcess().sweep(),
      startProcess().sweep(),
      startProcess().sweep(),
    ]);

    expect(results.reduce((sum, r) => sum + r.expired, 0)).toBe(2);
    expect(log.messages("subscription.grace.expired")).toHaveLength(2);
  });

  describe("renewal", () => {
    it("cancels a pending expiration and logs it", async () => {
      const sub = await seed();
      now = at(1);
      const service = startProcess();
      await service.sweep();

      const result = await service.renew({
        wallet: WALLET,
        keyId: KEY_ID,
        expiryDate: at(24 * 30),
      });
      expect(result).toMatchObject({ renewed: true, previousState: "grace", cancelledGrace: true });
      expect(await reload(sub.id)).toMatchObject({
        status: "active",
        isActive: true,
        graceEndsAt: null,
      });

      // The original grace end passes without effect.
      now = at(48);
      expect(await service.sweep()).toMatchObject({ enteredGrace: 0, expired: 0 });
      expect(await reload(sub.id)).toMatchObject({ status: "active", isActive: true });
      expect(log.messages("subscription.renewed")[0].meta).toMatchObject({
        previousState: "grace",
        cancelledGrace: true,
        reactivated: false,
      });
    });

    it("restores access to an expired subscription", async () => {
      const sub = await seed();
      now = at(100);
      const service = startProcess();
      await service.sweep();

      const result = await service.renew({ wallet: WALLET, keyId: KEY_ID, expiryDate: at(500) });
      expect(result).toMatchObject({
        renewed: true,
        previousState: "expired",
        cancelledGrace: false,
      });
      expect(await reload(sub.id)).toMatchObject({
        status: "active",
        isActive: true,
        expiredAt: null,
      });
      expect(log.messages("subscription.renewed")[0].meta).toMatchObject({ reactivated: true });
    });

    it("ignores a delayed renewal that would shorten the subscription", async () => {
      const sub = await seed({ expiryDate: at(500) });
      now = at(1);
      const result = await startProcess().renew({
        wallet: WALLET,
        keyId: KEY_ID,
        expiryDate: at(200),
      });
      expect(result).toMatchObject({ renewed: false, reason: "stale_renewal" });
      expect((await reload(sub.id)).expiryDate?.toISOString()).toBe(at(500).toISOString());
    });

    it("is idempotent when the same renewal is replayed", async () => {
      await seed();
      now = at(1);
      const service = startProcess();
      await service.sweep();
      await service.renew({ wallet: WALLET, keyId: KEY_ID, expiryDate: at(300) });
      const replay = await service.renew({ wallet: WALLET, keyId: KEY_ID, expiryDate: at(300) });
      expect(replay).toMatchObject({ renewed: false, reason: "stale_renewal" });
      expect(log.messages("subscription.renewed")).toHaveLength(1);
    });

    it("rejects an expiry that is not in the future", async () => {
      await seed();
      now = at(1);
      await expect(
        startProcess().renew({ wallet: WALLET, keyId: KEY_ID, expiryDate: at(1) })
      ).rejects.toMatchObject({ code: "INVALID_RENEWAL", statusCode: 400 });
    });

    it("reports an unknown subscription without creating one", async () => {
      const result = await startProcess().renew({
        wallet: WALLET,
        keyId: KEY_ID,
        expiryDate: at(10),
      });
      expect(result).toMatchObject({ renewed: false, reason: "not_found" });
      expect(await dataSource.getRepository(KeySubscription).count()).toBe(0);
    });

    it("wins over an expiration the sweep had already decided on", async () => {
      const sub = await seed();
      now = at(1);
      const service = startProcess();
      await service.sweep();
      now = at(30);

      // The renewal commits after the sweep has read the row as due but before
      // it writes: the conditional UPDATE must not expire the renewed row.
      const original = SelectQueryBuilder.prototype.getMany;
      let renewed = false;
      jest.spyOn(SelectQueryBuilder.prototype, "getMany").mockImplementation(async function (
        this: SelectQueryBuilder<KeySubscription>
      ) {
        const rows = await original.call(this);
        if (!renewed && rows.some((row) => (row as KeySubscription).status === "grace")) {
          renewed = true;
          await service.renew({ wallet: WALLET, keyId: KEY_ID, expiryDate: at(500) });
        }
        return rows;
      });

      expect(await service.sweep()).toMatchObject({ expired: 0, skippedConcurrent: 1 });
      expect(await reload(sub.id)).toMatchObject({ status: "active", isActive: true });
      expect(log.messages("subscription.grace.expired")).toHaveLength(0);
    });

    it("keeps a just-renewed row active when the sweep read it as lapsed", async () => {
      const sub = await seed();
      now = at(30);
      const service = startProcess();
      const original = SelectQueryBuilder.prototype.getMany;
      let renewed = false;
      jest.spyOn(SelectQueryBuilder.prototype, "getMany").mockImplementation(async function (
        this: SelectQueryBuilder<KeySubscription>
      ) {
        const rows = await original.call(this);
        if (!renewed && rows.length > 0) {
          renewed = true;
          await service.renew({ wallet: WALLET, keyId: KEY_ID, expiryDate: at(500) });
        }
        return rows;
      });

      expect(await service.sweep()).toMatchObject({ expired: 0, skippedConcurrent: 1 });
      expect(await reload(sub.id)).toMatchObject({ status: "active", isActive: true });
    });

    describe("subscription_renewed events", () => {
      const event = (data: unknown): DecodedSorobanEvent => ({
        id: "evt-1",
        contractId: KEY_ID,
        ledger: 1,
        ledgerClosedAt: T0.toISOString(),
        txHash: "tx-renew",
        topic: "subscription_renewed",
        topics: [],
        data,
        inSuccessfulContractCall: true,
      });

      it("renews from an indexed event (unix seconds)", async () => {
        const sub = await seed();
        now = at(1);
        const service = startProcess();
        await service.sweep();
        await service.handle(
          event({
            wallet: WALLET,
            key_id: KEY_ID,
            expires_at: Math.floor(at(100).getTime() / 1000),
          })
        );
        const row = await reload(sub.id);
        expect(row).toMatchObject({ status: "active", isActive: true });
        expect(row.expiryDate?.toISOString()).toBe(at(100).toISOString());
        expect(log.messages("subscription.renewed")[0].meta).toMatchObject({
          source: "event:tx-renew",
        });
      });

      it("logs and skips malformed or already-lapsed renewals", async () => {
        await seed();
        now = at(1);
        const service = startProcess();
        await service.handle(event({ wallet: WALLET }));
        await service.handle(
          event({ wallet: WALLET, key_id: KEY_ID, expires_at: "2020-01-01T00:00:00Z" })
        );
        expect(log.messages("subscription.renewal.malformed_event")).toHaveLength(1);
        expect(log.messages("subscription.renewal.already_lapsed")).toHaveLength(1);
      });
    });
  });

  describe("scheduler restarts", () => {
    it("keeps the grace end fixed across a restart mid-grace", async () => {
      const sub = await seed();
      now = at(1);
      await startProcess().sweep();

      // New process, 10 hours later: still in grace, same deadline.
      now = at(11);
      expect(await startProcess().sweep()).toMatchObject({ enteredGrace: 0, expired: 0 });
      const row = await reload(sub.id);
      expect(row.status).toBe("grace");
      expect(row.graceEndsAt?.toISOString()).toBe(at(24).toISOString());

      // Another restart after the deadline expires it.
      now = at(24.5);
      expect(await startProcess().sweep()).toMatchObject({ expired: 1 });
    });

    it("does not extend grace for an outage that covered the whole grace period", async () => {
      const sub = await seed();
      // The process was down from before expiry until well after grace ended.
      now = at(40);
      expect(await startProcess().sweep()).toMatchObject({ enteredGrace: 0, expired: 1 });

      const row = await reload(sub.id);
      expect(row).toMatchObject({ status: "expired", isActive: false });
      expect(row.graceEndsAt?.toISOString()).toBe(at(24).toISOString());
      expect(log.messages("subscription.grace.expired")[0].meta).toMatchObject({
        from: "active",
        lateByMs: 16 * HOUR,
      });
    });

    it("measures grace from the expiry date when catching up after downtime", async () => {
      const sub = await seed();
      now = at(20);
      await startProcess().sweep();
      // Only four hours of grace are left, not a fresh 24.
      expect((await reload(sub.id)).graceEndsAt?.toISOString()).toBe(at(24).toISOString());
    });

    it("keeps an existing grace deadline when the policy changes across a restart", async () => {
      const started = await seed();
      now = at(1);
      await startProcess(policy({ defaultGraceHours: 24 })).sweep();

      const lapsesLater = await seed({ wallet: "GLATER", expiryDate: at(2) });
      now = at(3);
      await startProcess(policy({ defaultGraceHours: 48 })).sweep();

      expect((await reload(started.id)).graceEndsAt?.toISOString()).toBe(at(24).toISOString());
      expect((await reload(lapsesLater.id)).graceEndsAt?.toISOString()).toBe(at(50).toISOString());
    });

    it("is idempotent: repeated sweeps after a restart change nothing more", async () => {
      await seed();
      now = at(30);
      const service = startProcess();
      await service.sweep();
      expect(await startProcess().sweep()).toMatchObject({
        enteredGrace: 0,
        expired: 0,
        skippedConcurrent: 0,
      });
      expect(log.messages("subscription.grace.expired")).toHaveLength(1);
    });

    it("processes more lapsed rows than one batch", async () => {
      for (let i = 0; i < 5; i += 1) await seed({ wallet: `GBATCH${i}` });
      now = at(1);
      expect(await startProcess().sweep()).toMatchObject({ enteredGrace: 5 });
    });
  });
});

describe("scheduleSubscriptionGraceJob", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function fakeLifecycle(impl?: () => Promise<unknown>) {
    const sweep = jest.fn(
      impl ?? (async () => ({ enteredGrace: 0, expired: 0, skippedConcurrent: 0, durationMs: 0 }))
    );
    return { sweep } as unknown as SubscriptionLifecycleService & { sweep: jest.Mock };
  }

  it("sweeps immediately on startup, then on every interval", async () => {
    const lifecycle = fakeLifecycle();
    const scheduler = scheduleSubscriptionGraceJob(lifecycle, {
      intervalMs: 1000,
      logger: recordingLogger().logger,
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(lifecycle.sweep).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(3000);
    expect(lifecycle.sweep).toHaveBeenCalledTimes(4);
    scheduler.stop();
  });

  it("keeps running after a failed sweep", async () => {
    let calls = 0;
    const lifecycle = fakeLifecycle(async () => {
      calls += 1;
      if (calls === 1) throw new Error("database unavailable");
      return { enteredGrace: 0, expired: 0, skippedConcurrent: 0, durationMs: 0 };
    });
    const log = recordingLogger();
    const scheduler = scheduleSubscriptionGraceJob(lifecycle, {
      intervalMs: 1000,
      logger: log.logger,
    });
    await jest.advanceTimersByTimeAsync(2000);
    expect(lifecycle.sweep).toHaveBeenCalledTimes(3);
    expect(log.messages("SubscriptionGraceJob: Sweep failed")).toHaveLength(1);
    scheduler.stop();
  });

  it("does not overlap a slow sweep", async () => {
    let release: () => void = () => undefined;
    const lifecycle = fakeLifecycle(
      () =>
        new Promise(
          (resolve) =>
            (release = () =>
              resolve({ enteredGrace: 0, expired: 0, skippedConcurrent: 0, durationMs: 0 }))
        )
    );
    const scheduler = scheduleSubscriptionGraceJob(lifecycle, {
      intervalMs: 1000,
      logger: recordingLogger().logger,
    });
    await jest.advanceTimersByTimeAsync(5000);
    expect(lifecycle.sweep).toHaveBeenCalledTimes(1);
    release();
    await jest.advanceTimersByTimeAsync(1000);
    expect(lifecycle.sweep).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it("stops sweeping once stopped, and a new scheduler resumes", async () => {
    const lifecycle = fakeLifecycle();
    const first = scheduleSubscriptionGraceJob(lifecycle, {
      intervalMs: 1000,
      logger: recordingLogger().logger,
    });
    await jest.advanceTimersByTimeAsync(0);
    first.stop();
    await jest.advanceTimersByTimeAsync(5000);
    expect(lifecycle.sweep).toHaveBeenCalledTimes(1);

    const second = scheduleSubscriptionGraceJob(lifecycle, {
      intervalMs: 1000,
      logger: recordingLogger().logger,
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(lifecycle.sweep).toHaveBeenCalledTimes(2);
    second.stop();
  });

  it("skips sweeps during maintenance mode", async () => {
    let maintenance = true;
    const lifecycle = fakeLifecycle();
    const scheduler = scheduleSubscriptionGraceJob(lifecycle, {
      intervalMs: 1000,
      logger: recordingLogger().logger,
      isMaintenanceMode: () => maintenance,
    });
    await jest.advanceTimersByTimeAsync(2000);
    expect(lifecycle.sweep).not.toHaveBeenCalled();
    maintenance = false;
    await jest.advanceTimersByTimeAsync(1000);
    expect(lifecycle.sweep).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });
});

describe("subscription status with grace (on-chain)", () => {
  const LEDGER = 1_000_000;
  const ledgersPerHour = LEDGERS_PER_DAY / 24;

  function statusService(
    reading: Partial<KeyHoldingReading>,
    options: { withPolicy?: boolean; type?: string } = {}
  ) {
    const cache = new TtlCache({ ttlSeconds: 30, namespace: "test-subscriptions", enabled: true });
    const setSpy = jest.spyOn(cache, "set");
    const service = createSubscriptionStatusService({
      holdingReader: {
        readHolding: async () => ({
          balance: "100",
          minBalance: "10",
          expiryLedger: null,
          ledger: LEDGER,
          ...reading,
        }),
      },
      cache,
      now: () => T0,
      gracePolicy: options.withPolicy === false ? undefined : policy(),
      resolveSubscriptionType: async () => options.type ?? null,
    });
    return { service, setSpy };
  }

  it("keeps access during grace and reports when it ends", async () => {
    const { service } = statusService({ expiryLedger: LEDGER - 2 * ledgersPerHour });
    const view = await service.getStatus({ wallet: WALLET, keyId: KEY_ID });
    expect(view).toMatchObject({ subscribed: true, state: "grace", daysRemaining: 0 });
    expect(view.graceEndsAt).toBe(at(22).toISOString());
  });

  it("uses the grace period of the wallet's subscription type", async () => {
    const { service } = statusService(
      { expiryLedger: LEDGER - 30 * ledgersPerHour },
      { type: "vip" }
    );
    expect(await service.getStatus({ wallet: WALLET, keyId: KEY_ID })).toMatchObject({
      subscribed: true,
      state: "grace",
    });
  });

  it("reports expired once grace has run out", async () => {
    const { service } = statusService({ expiryLedger: LEDGER - 30 * ledgersPerHour });
    expect(await service.getStatus({ wallet: WALLET, keyId: KEY_ID })).toMatchObject({
      subscribed: false,
      state: "expired",
      graceEndsAt: at(-6).toISOString(),
    });
  });

  it("gives no grace for a balance below the minimum", async () => {
    const { service } = statusService({ balance: "1", expiryLedger: LEDGER - ledgersPerHour });
    expect(await service.getStatus({ wallet: WALLET, keyId: KEY_ID })).toMatchObject({
      subscribed: false,
      state: "insufficient_holding",
      graceEndsAt: null,
    });
  });

  it("ends access at expiry when no policy is configured", async () => {
    const { service } = statusService({ expiryLedger: LEDGER }, { withPolicy: false });
    expect(await service.getStatus({ wallet: WALLET, keyId: KEY_ID })).toMatchObject({
      subscribed: false,
      state: "expired",
    });
  });

  it("reports active with days remaining before expiry", async () => {
    const { service } = statusService({ expiryLedger: LEDGER + LEDGERS_PER_DAY });
    expect(await service.getStatus({ wallet: WALLET, keyId: KEY_ID })).toMatchObject({
      subscribed: true,
      state: "active",
      graceEndsAt: null,
      daysRemaining: 1,
    });
  });

  it("does not cache an answer past the moment grace ends", async () => {
    // Grace ends 10 seconds from now (2 ledgers at 5s).
    const { service, setSpy } = statusService({
      expiryLedger: LEDGER - 24 * ledgersPerHour + 2,
    });
    await service.getStatus({ wallet: WALLET, keyId: KEY_ID });
    expect(setSpy.mock.calls[0][2]).toBe(10);
  });
});

describe("GET /subscriptions/grace-policy", () => {
  it("publishes the states, per-type grace and bounds", async () => {
    const app = express();
    app.use("/subscriptions", createSubscriptionsRouter({ gracePolicy: policy() }));
    const res = await request(app).get("/subscriptions/grace-policy");
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      states: ["active", "grace", "expired"],
      defaultType: "default",
      defaultGraceHours: 24,
      graceHoursByType: { vip: 72, trial: 0 },
      bounds: { minGraceHours: 0, maxGraceHours: 168, absoluteMaxGraceHours: 720 },
    });
  });

  it("is not mounted without a policy", async () => {
    const app = express();
    app.use("/subscriptions", createSubscriptionsRouter({}));
    expect((await request(app).get("/subscriptions/grace-policy")).status).toBe(404);
  });
});
