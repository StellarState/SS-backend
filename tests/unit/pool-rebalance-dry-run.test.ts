import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import type { DataSource } from "typeorm";
import { createAdminRouter } from "../../src/routes/admin/admin.routes";
import { createErrorMiddleware } from "../../src/middleware/error.middleware";
import { logger } from "../../src/observability/logger";
import type { PoolRebalance } from "../../src/models/PoolRebalance.model";
import { PoolRebalanceService } from "../../src/services/pool-rebalance.service";
import {
  createPoolRebalancePlanService,
  loadPoolRebalanceLimits,
  type PoolRebalanceExecutor,
  type PoolRebalanceLimits,
} from "../../src/services/pool-rebalance-plan.service";
import { UserType } from "../../src/types/enums";

/**
 * Issue #900 — admin dry-run report for pool rebalances, with execution bound
 * to the reviewed snapshot.
 */

const ADMIN_KEY = "pool-rebalance-test-admin-key";
const ADMIN_WALLET = "GADMIN";
const INVESTOR_WALLET = "GINVESTOR";
const NOW = new Date();
const FUTURE = new Date(Date.now() + 24 * 60 * 60 * 1000);

type Row = PoolRebalance;

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    id: "rb-1",
    poolId: "pool-1",
    status: "pending",
    oldWeights: { A: "50", B: "50" },
    newWeights: { A: "20", B: "30", C: "50" },
    eta: new Date("2026-12-18T00:00:00.000Z"),
    proposedAt: new Date("2026-12-17T00:00:00.000Z"),
    executedAt: null,
    proposedEventId: "evt-proposed-1",
    executedEventId: null,
    createdAt: new Date("2026-12-17T00:00:00.000Z"),
    ...overrides,
  };
}

/** In-memory pool_rebalances table. `update` is atomic, like a single SQL UPDATE. */
function createStore(initial: Row[]) {
  const rows = new Map(initial.map((row) => [row.id, { ...row }]));
  const writes: string[] = [];
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, expected]) => {
      const actual = (row as unknown as Record<string, unknown>)[key];
      if (
        expected &&
        typeof expected === "object" &&
        (expected as { type?: string }).type === "in"
      ) {
        return ((expected as { value: unknown[] }).value ?? []).includes(actual);
      }
      return actual === expected;
    });

  const repo = {
    findOne: async ({
      where,
      order,
    }: {
      where: Record<string, unknown>;
      order?: Record<string, "ASC" | "DESC">;
    }) => {
      await tick();
      const found = [...rows.values()].filter((row) => matches(row, where));
      for (const [key, direction] of Object.entries(order ?? {}).reverse()) {
        found.sort((a, b) => {
          const av = (a as unknown as Record<string, unknown>)[key] as Date | string | null;
          const bv = (b as unknown as Record<string, unknown>)[key] as Date | string | null;
          const an = av instanceof Date ? av.getTime() : String(av);
          const bn = bv instanceof Date ? bv.getTime() : String(bv);
          const cmp = an < bn ? -1 : an > bn ? 1 : 0;
          return direction === "DESC" ? -cmp : cmp;
        });
      }
      return found[0] ? { ...found[0] } : null;
    },
    update: async (criteria: Record<string, unknown>, patch: Partial<Row>) => {
      writes.push(`update:${JSON.stringify(criteria)}`);
      let affected = 0;
      for (const row of rows.values()) {
        if (matches(row, criteria)) {
          Object.assign(row, patch);
          affected += 1;
        }
      }
      return { affected };
    },
    save: async (row: Row) => {
      writes.push(`save:${row.id ?? "new"}`);
      const saved = { ...row, id: row.id ?? `rb-${rows.size + 1}` } as Row;
      rows.set(saved.id, saved);
      return saved;
    },
    create: (row: Partial<Row>) => ({ ...row }) as Row,
  };

  const dataSource = { getRepository: () => repo } as unknown as DataSource;
  return { rows, writes, repo, dataSource };
}

function createExecutor(impl?: PoolRebalanceExecutor["execute"]) {
  const execute = jest.fn(impl ?? (async () => ({ reference: "tx-hash-1" })));
  return { execute } as PoolRebalanceExecutor & { execute: jest.Mock };
}

const users: Record<string, { userType: UserType }> = {
  [ADMIN_WALLET]: { userType: UserType.ADMIN },
  [INVESTOR_WALLET]: { userType: UserType.INVESTOR },
};

const authService = {
  getCurrentUser: async (token: string) => {
    const { sub } = jwt.decode(token) as { sub: string };
    const user = users[sub];
    if (!user) throw new Error("unknown user");
    return {
      id: sub,
      stellarAddress: sub,
      email: null,
      userType: user.userType,
      kycStatus: "approved",
      createdAt: NOW,
      updatedAt: NOW,
    };
  },
};

const bearer = (wallet: string) => `Bearer ${jwt.sign({ sub: wallet }, "test-secret")}`;

function buildApp(
  store: ReturnType<typeof createStore>,
  options: { executor?: PoolRebalanceExecutor; env?: Record<string, string> } = {}
) {
  process.env.ADMIN_API_KEY = ADMIN_KEY;
  delete process.env.POOL_REBALANCE_MAX_TRANSFER_AMOUNT;
  delete process.env.POOL_REBALANCE_MAX_TOTAL_TRANSFER_AMOUNT;
  Object.assign(process.env, options.env ?? {});

  const app = express();
  app.use(express.json());
  app.use(
    "/api/v1/admin",
    createAdminRouter({
      dataSource: store.dataSource,
      allowedCidrs: [],
      authService: authService as never,
      poolRebalanceExecutor: options.executor,
    })
  );
  app.use(createErrorMiddleware(logger));
  return app;
}

const dryRun = (app: express.Application, totalValue: string | null = "1000", pool = "pool-1") =>
  request(app)
    .get(`/api/v1/admin/pools/${pool}/rebalances/dry-run`)
    .query(totalValue === null ? {} : { total_value: totalValue })
    .set("x-admin-key", ADMIN_KEY);

const execute = (
  app: express.Application,
  body: Record<string, unknown>,
  rebalanceId = "rb-1",
  pool = "pool-1"
) =>
  request(app)
    .post(`/api/v1/admin/pools/${pool}/rebalances/${rebalanceId}/execute`)
    .set("x-admin-key", ADMIN_KEY)
    .send(body);

beforeAll(() => {
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "error").mockImplementation(() => undefined);
});

afterAll(() => {
  jest.restoreAllMocks();
  delete process.env.ADMIN_API_KEY;
});

describe("GET /admin/pools/:poolId/rebalances/dry-run", () => {
  it("reports source, target, amount and validation outcome for the pending proposal", async () => {
    const app = buildApp(createStore([makeRow()]));

    const res = await dryRun(app);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      rebalance_id: "rb-1",
      pool_id: "pool-1",
      status: "pending",
      total_value: "1000",
      eta_reached: true,
      current_allocations: { A: "500", B: "500", C: "0" },
      target_allocations: { A: "200", B: "300", C: "500" },
      transfers: [
        { source: "A", target: "C", amount: "300", within_limit: true },
        { source: "B", target: "C", amount: "200", within_limit: true },
      ],
      total_transfer_amount: "500",
      validation: { valid: true, executable_now: true, errors: [], warnings: [] },
    });
    expect(res.body.data.snapshot_id).toMatch(/^[0-9a-f]{64}$/);
  });

  it("has no side effects and is deterministic", async () => {
    const store = createStore([makeRow()]);
    const before = JSON.stringify([...store.rows.values()]);
    const app = buildApp(store, { executor: createExecutor() });

    const first = await dryRun(app);
    const second = await dryRun(app);

    expect(store.writes).toEqual([]);
    expect(JSON.stringify([...store.rows.values()])).toBe(before);
    expect(second.body.data.snapshot_id).toBe(first.body.data.snapshot_id);
  });

  it("keeps allocations exact when the value does not divide evenly", async () => {
    const app = buildApp(
      createStore([makeRow({ oldWeights: { A: "1" }, newWeights: { A: "1", B: "1", C: "1" } })])
    );

    const res = await dryRun(app, "100");

    expect(res.body.data.target_allocations).toEqual({ A: "34", B: "33", C: "33" });
    const moved = res.body.data.transfers.reduce(
      (sum: bigint, t: { amount: string }) => sum + BigInt(t.amount),
      0n
    );
    expect(moved).toBe(66n);
  });

  it("flags transfers above the per-transfer limit", async () => {
    const app = buildApp(createStore([makeRow()]), {
      env: { POOL_REBALANCE_MAX_TRANSFER_AMOUNT: "250" },
    });

    const res = await dryRun(app);

    expect(res.body.data.transfers).toEqual([
      { source: "A", target: "C", amount: "300", within_limit: false },
      { source: "B", target: "C", amount: "200", within_limit: true },
    ]);
    expect(res.body.data.validation.valid).toBe(false);
    expect(res.body.data.validation.executable_now).toBe(false);
    expect(res.body.data.validation.errors).toEqual([
      expect.objectContaining({
        code: "TRANSFER_LIMIT_EXCEEDED",
        details: expect.objectContaining({ amount: "300", limit: "250" }),
      }),
    ]);
  });

  it("flags rebalances above the total transfer limit", async () => {
    const app = buildApp(createStore([makeRow()]), {
      env: { POOL_REBALANCE_MAX_TOTAL_TRANSFER_AMOUNT: "499" },
    });

    const res = await dryRun(app);

    expect(res.body.data.validation.errors).toEqual([
      expect.objectContaining({ code: "TOTAL_TRANSFER_LIMIT_EXCEEDED" }),
    ]);
  });

  it("reports malformed weights as a validation error instead of failing", async () => {
    const app = buildApp(createStore([makeRow({ newWeights: { A: "-1" } })]));

    const res = await dryRun(app);

    expect(res.status).toBe(200);
    expect(res.body.data.transfers).toEqual([]);
    expect(res.body.data.validation.errors).toEqual([
      expect.objectContaining({ code: "INVALID_WEIGHTS" }),
    ]);
  });

  it("warns when the timelock has not elapsed", async () => {
    const app = buildApp(createStore([makeRow({ eta: FUTURE })]));

    const res = await dryRun(app);

    expect(res.body.data.eta_reached).toBe(false);
    expect(res.body.data.validation).toMatchObject({ valid: true, executable_now: false });
    expect(res.body.data.validation.warnings).toEqual([
      expect.objectContaining({ code: "ETA_NOT_REACHED" }),
    ]);
  });

  it.each([[null], ["-5"], ["12.5"], ["abc"]])("rejects total_value %p with 400", async (value) => {
    const res = await dryRun(buildApp(createStore([makeRow()])), value);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_TOTAL_VALUE");
  });

  it("returns 404 when the pool has no pending rebalance", async () => {
    const res = await dryRun(buildApp(createStore([makeRow({ status: "executed" })])));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("REBALANCE_NOT_FOUND");
  });
});

describe("POST /admin/pools/:poolId/rebalances/:rebalanceId/execute", () => {
  async function reviewedSnapshot(app: express.Application, totalValue = "1000") {
    const res = await dryRun(app, totalValue);
    return res.body.data.snapshot_id as string;
  }

  it("executes the reviewed plan and marks the proposal executing", async () => {
    const store = createStore([makeRow()]);
    const executor = createExecutor();
    const app = buildApp(store, { executor });
    const snapshotId = await reviewedSnapshot(app);

    const res = await execute(app, { snapshot_id: snapshotId, total_value: "1000" });

    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({
      rebalance_id: "rb-1",
      status: "executing",
      snapshot_id: snapshotId,
      reference: "tx-hash-1",
      requested_by: "admin-key",
    });
    expect(executor.execute).toHaveBeenCalledTimes(1);
    expect(executor.execute).toHaveBeenCalledWith({
      rebalanceId: "rb-1",
      poolId: "pool-1",
      snapshotId,
      requestedBy: "admin-key",
      transfers: [
        { source: "A", target: "C", amount: "300" },
        { source: "B", target: "C", amount: "200" },
      ],
    });
    expect(store.rows.get("rb-1")?.status).toBe("executing");
  });

  it("rejects a snapshot reviewed at a different pool value as stale", async () => {
    const executor = createExecutor();
    const app = buildApp(createStore([makeRow()]), { executor });
    const snapshotId = await reviewedSnapshot(app, "1000");

    const res = await execute(app, { snapshot_id: snapshotId, total_value: "2000" });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: "REBALANCE_STALE",
      details: { reason: "snapshot_mismatch" },
    });
    expect(executor.execute).not.toHaveBeenCalled();
  });

  it("rejects the snapshot once a newer proposal supersedes it", async () => {
    const store = createStore([makeRow()]);
    const executor = createExecutor();
    const app = buildApp(store, { executor });
    const snapshotId = await reviewedSnapshot(app);

    await new PoolRebalanceService(store.dataSource, () => NOW).ingestProposed({
      poolId: "pool-1",
      oldWeights: { A: "50", B: "50" },
      newWeights: { A: "100" },
      eta: null,
      occurredAt: new Date("2026-12-18T06:00:00.000Z"),
    });
    const res = await execute(app, { snapshot_id: snapshotId, total_value: "1000" });

    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe("superseded");
    expect(executor.execute).not.toHaveBeenCalled();
  });

  it("rejects a snapshot whose proposal was already executed", async () => {
    const store = createStore([makeRow()]);
    const executor = createExecutor();
    const app = buildApp(store, { executor });
    const snapshotId = await reviewedSnapshot(app);
    store.rows.get("rb-1")!.status = "executed";

    const res = await execute(app, { snapshot_id: snapshotId, total_value: "1000" });

    expect(res.status).toBe(409);
    expect(res.body.error.details).toMatchObject({ reason: "not_pending", status: "executed" });
  });

  it("rejects the snapshot when the limits were reconfigured after review", async () => {
    const store = createStore([makeRow()]);
    const executor = createExecutor();
    const snapshotId = await reviewedSnapshot(buildApp(store, { executor }));

    const app = buildApp(store, {
      executor,
      env: { POOL_REBALANCE_MAX_TRANSFER_AMOUNT: "100000" },
    });
    const res = await execute(app, { snapshot_id: snapshotId, total_value: "1000" });

    expect(res.status).toBe(409);
    expect(res.body.error.details.reason).toBe("snapshot_mismatch");
  });

  it("never submits a transfer above the configured limit", async () => {
    const executor = createExecutor();
    const app = buildApp(createStore([makeRow()]), {
      executor,
      env: { POOL_REBALANCE_MAX_TRANSFER_AMOUNT: "250" },
    });
    const snapshotId = await reviewedSnapshot(app);

    const res = await execute(app, { snapshot_id: snapshotId, total_value: "1000" });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("REBALANCE_VALIDATION_FAILED");
    expect(res.body.error.details.errors[0].code).toBe("TRANSFER_LIMIT_EXCEEDED");
    expect(executor.execute).not.toHaveBeenCalled();
  });

  it("refuses to execute before the timelock elapses", async () => {
    const executor = createExecutor();
    const app = buildApp(createStore([makeRow({ eta: FUTURE })]), {
      executor,
    });
    const snapshotId = await reviewedSnapshot(app);

    const res = await execute(app, { snapshot_id: snapshotId, total_value: "1000" });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("REBALANCE_ETA_NOT_REACHED");
    expect(executor.execute).not.toHaveBeenCalled();
  });

  it("returns the proposal to pending when submission fails", async () => {
    const store = createStore([makeRow()]);
    const executor = createExecutor(async () => {
      throw new Error("horizon timeout");
    });
    const app = buildApp(store, { executor });
    const snapshotId = await reviewedSnapshot(app);

    const res = await execute(app, { snapshot_id: snapshotId, total_value: "1000" });

    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe("REBALANCE_EXECUTION_FAILED");
    expect(store.rows.get("rb-1")?.status).toBe("pending");
  });

  it("lets exactly one of several concurrent executions through", async () => {
    const store = createStore([makeRow()]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const executor = createExecutor(async () => {
      await gate;
      return { reference: "tx-hash-1" };
    });
    const app = buildApp(store, { executor });
    const snapshotId = await reviewedSnapshot(app);

    const attempts = Array.from({ length: 5 }, () =>
      execute(app, { snapshot_id: snapshotId, total_value: "1000" })
    );
    // Hold the winner inside the executor until every request has been sent.
    setTimeout(release, 100);
    const results = await Promise.all(attempts);

    const accepted = results.filter((res) => res.status === 202);
    const rejected = results.filter((res) => res.status === 409);
    expect(accepted).toHaveLength(1);
    expect(rejected).toHaveLength(4);
    rejected.forEach((res) => expect(res.body.error.code).toBe("REBALANCE_STALE"));
    expect(executor.execute).toHaveBeenCalledTimes(1);
    expect(store.rows.get("rb-1")?.status).toBe("executing");
  });

  it("lets only the compare-and-set winner submit when every caller passes the pre-checks", async () => {
    const store = createStore([makeRow()]);
    const executor = createExecutor();
    const service = createPoolRebalancePlanService(store.dataSource, {
      executor,
      limits: loadPoolRebalanceLimits({}),
    });
    const { snapshot_id: snapshotId } = await service.dryRun("pool-1", "1000");

    // Hold every pre-check read result until all callers have read, then
    // release them together: each caller sees the row pending, so only the
    // atomic pending -> executing update can stop the losers.
    const callers = 5;
    const findOne = store.repo.findOne;
    let held: Array<() => void> = [];
    let barrierReads = callers * 2;
    store.repo.findOne = async (args) => {
      const row = await findOne(args);
      if (barrierReads > 0) {
        barrierReads -= 1;
        await new Promise<void>((resolve) => {
          held.push(resolve);
          if (held.length === callers) {
            const release = held;
            held = [];
            release.forEach((fn) => fn());
          }
        });
      }
      return row;
    };

    const results = await Promise.allSettled(
      Array.from({ length: callers }, (_, i) =>
        service.execute({
          poolId: "pool-1",
          rebalanceId: "rb-1",
          snapshotId,
          totalValue: "1000",
          requestedBy: `admin-${i}`,
        })
      )
    );

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(4);
    rejected.forEach((r) =>
      expect(r.reason).toMatchObject({
        code: "REBALANCE_STALE",
        statusCode: 409,
        details: { reason: "concurrent_execution" },
      })
    );
    expect(executor.execute).toHaveBeenCalledTimes(1);
  });

  it("validates the request before anything else", async () => {
    const app = buildApp(createStore([makeRow()]), { executor: createExecutor() });

    const missing = await execute(app, { total_value: "1000" });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe("INVALID_SNAPSHOT_ID");

    const badValue = await execute(app, { snapshot_id: "a".repeat(64), total_value: "x" });
    expect(badValue.status).toBe(400);
    expect(badValue.body.error.code).toBe("INVALID_TOTAL_VALUE");
  });

  it("returns 503 when no executor is configured", async () => {
    const store = createStore([makeRow()]);
    const app = buildApp(store);
    const snapshotId = await reviewedSnapshot(app);

    const res = await execute(app, { snapshot_id: snapshotId, total_value: "1000" });

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("REBALANCE_EXECUTOR_UNAVAILABLE");
    expect(store.writes).toEqual([]);
  });

  it("returns 404 for a rebalance that belongs to another pool", async () => {
    const app = buildApp(createStore([makeRow()]), { executor: createExecutor() });
    const res = await execute(
      app,
      { snapshot_id: "a".repeat(64), total_value: "1000" },
      "rb-1",
      "pool-2"
    );
    expect(res.status).toBe(404);
  });
});

describe("authorization", () => {
  const call = (app: express.Application, kind: "dry-run" | "execute") =>
    kind === "dry-run"
      ? request(app).get("/api/v1/admin/pools/pool-1/rebalances/dry-run?total_value=1000")
      : request(app)
          .post("/api/v1/admin/pools/pool-1/rebalances/rb-1/execute")
          .send({ snapshot_id: "a".repeat(64), total_value: "1000" });

  it.each(["dry-run", "execute"] as const)("%s requires credentials", async (kind) => {
    const executor = createExecutor();
    const res = await call(buildApp(createStore([makeRow()]), { executor }), kind);
    expect(res.status).toBe(401);
    expect(executor.execute).not.toHaveBeenCalled();
  });

  it.each(["dry-run", "execute"] as const)("%s is forbidden to non-admin users", async (kind) => {
    const executor = createExecutor();
    const res = await call(buildApp(createStore([makeRow()]), { executor }), kind).set(
      "Authorization",
      bearer(INVESTOR_WALLET)
    );
    expect(res.status).toBe(403);
    expect(executor.execute).not.toHaveBeenCalled();
  });

  it.each(["dry-run", "execute"] as const)("%s rejects a wrong admin key", async (kind) => {
    const res = await call(buildApp(createStore([makeRow()])), kind).set("x-admin-key", "wrong");
    expect(res.status).toBe(401);
  });

  it("allows admin JWTs and records the admin as the requester", async () => {
    const executor = createExecutor();
    const app = buildApp(createStore([makeRow()]), { executor });

    const report = await request(app)
      .get("/api/v1/admin/pools/pool-1/rebalances/dry-run?total_value=1000")
      .set("Authorization", bearer(ADMIN_WALLET));
    expect(report.status).toBe(200);

    const res = await request(app)
      .post("/api/v1/admin/pools/pool-1/rebalances/rb-1/execute")
      .set("Authorization", bearer(ADMIN_WALLET))
      .send({ snapshot_id: report.body.data.snapshot_id, total_value: "1000" });
    expect(res.status).toBe(202);
    expect(res.body.data.requested_by).toBe(ADMIN_WALLET);
  });
});

describe("indexer and configuration", () => {
  it("marks the executing proposal executed when the on-chain event arrives", async () => {
    const store = createStore([
      makeRow({ id: "rb-1", status: "executing" }),
      makeRow({ id: "rb-2", proposedAt: new Date("2026-12-18T00:00:00.000Z") }),
    ]);

    const result = await new PoolRebalanceService(store.dataSource, () => NOW).ingestExecuted({
      poolId: "pool-1",
      eventId: "evt-exec-1",
    });

    expect(result?.id).toBe("rb-1");
    expect(store.rows.get("rb-1")?.status).toBe("executed");
    expect(store.rows.get("rb-2")?.status).toBe("pending");
  });

  it("reads limits from the environment and rejects malformed values", () => {
    const limits: PoolRebalanceLimits = loadPoolRebalanceLimits({
      POOL_REBALANCE_MAX_TRANSFER_AMOUNT: "10",
      POOL_REBALANCE_MAX_TOTAL_TRANSFER_AMOUNT: "20",
    });
    expect(limits).toEqual({ maxTransferAmount: 10n, maxTotalTransferAmount: 20n });

    for (const bad of ["0", "-1", "1.5", "lots"]) {
      expect(() => loadPoolRebalanceLimits({ POOL_REBALANCE_MAX_TRANSFER_AMOUNT: bad })).toThrow(
        /POOL_REBALANCE_MAX_TRANSFER_AMOUNT/
      );
    }
  });
});
