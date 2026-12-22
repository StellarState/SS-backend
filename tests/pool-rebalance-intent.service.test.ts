/**
 * Tests for PoolRebalanceIntentService (issue #901).
 *
 * Uses in-memory fake repositories so no database is required. All
 * acceptance criteria are exercised:
 *   - Partial rebalances cannot remain silent terminal states
 *   - Retries do not repeat confirmed transfers
 *   - Compensation is audited (logged)
 *   - Restart and provider-failure paths pass
 */
import {
  PoolRebalanceIntentService,
  type PlannedTransfer,
  type PoolTransferExecutor,
  type StepExecutionResult,
  type StepReversalResult,
} from "../src/services/pool-rebalance-intent.service";
import {
  PoolRebalanceIntent,
  TERMINAL_INTENT_STATUSES,
  type PoolRebalanceIntentStatus,
} from "../src/models/PoolRebalanceIntent.model";
import {
  PoolRebalanceIntentStep,
  type PoolRebalanceIntentStepStatus,
} from "../src/models/PoolRebalanceIntentStep.model";
import { PoolRebalance } from "../src/models/PoolRebalance.model";
import type { AppLogger, LogMetadata } from "../src/observability/logger";

// ─── Helpers ─────────────────────────────────────────────────────────────────

interface LogEntry {
  level: string;
  message: string;
  metadata: LogMetadata;
}

class CaptureLogger implements AppLogger {
  readonly entries: LogEntry[] = [];
  private log(level: string, message: string, metadata: LogMetadata = {}): void {
    this.entries.push({ level, message, metadata });
  }
  debug(m: string, meta: LogMetadata = {}): void {
    this.log("debug", m, meta);
  }
  info(m: string, meta: LogMetadata = {}): void {
    this.log("info", m, meta);
  }
  warn(m: string, meta: LogMetadata = {}): void {
    this.log("warn", m, meta);
  }
  error(m: string, meta: LogMetadata = {}): void {
    this.log("error", m, meta);
  }
  child(): AppLogger {
    return this;
  }

  eventsOfType(event: string): LogEntry[] {
    return this.entries.filter((e) => (e.metadata as Record<string, unknown>).event === event);
  }
}

type IntentRow = PoolRebalanceIntent & { _version?: number };
type StepRow = PoolRebalanceIntentStep;
type RebalanceRow = PoolRebalance;

interface FakeDataSource {
  getRepository(entity: unknown): unknown;
  transaction<T>(work: (manager: FakeDataSource) => Promise<T>): Promise<T>;
  _intentStore: IntentRow[];
  _stepStore: StepRow[];
  _rebalanceStore: RebalanceRow[];
}

function buildFakeDataSource(
  rebalances: RebalanceRow[] = [],
  intents: IntentRow[] = [],
  steps: StepRow[] = []
) {
  let idSeq = 0;
  const nextId = () => `id-${++idSeq}`;

  const intentStore = [...intents];
  const stepStore = [...steps];
  const rebalanceStore = [...rebalances];

  const intentRepo = {
    create: (data: Partial<IntentRow>): IntentRow =>
      ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }) as IntentRow,

    save: async (row: IntentRow): Promise<IntentRow> => {
      row.id ??= nextId();
      const idx = intentStore.findIndex((r) => r.id === row.id);
      const full: IntentRow = {
        ...row,
        updatedAt: new Date(),
        createdAt: row.createdAt ?? new Date(),
      };
      if (idx >= 0) intentStore[idx] = full;
      else intentStore.push(full);
      return full;
    },

    findOne: async (opts: { where: { id?: string } }): Promise<IntentRow | null> =>
      intentStore.find((r) => r.id === opts.where.id) ?? null,

    findAndCount: async (opts: {
      where?: Partial<IntentRow>;
      order?: Record<string, string>;
      skip?: number;
      take?: number;
    }): Promise<[IntentRow[], number]> => {
      let result = [...intentStore];
      if (opts.where?.poolId) result = result.filter((r) => r.poolId === opts.where!.poolId);
      if (opts.where?.status) result = result.filter((r) => r.status === opts.where!.status);
      return [
        result.slice(opts.skip ?? 0, (opts.skip ?? 0) + (opts.take ?? result.length)),
        result.length,
      ];
    },

    update: async (
      where: { id: string },
      patch: Partial<IntentRow>
    ): Promise<{ affected: number }> => {
      const idx = intentStore.findIndex((r) => r.id === where.id);
      if (idx < 0) return { affected: 0 };
      intentStore[idx] = { ...intentStore[idx], ...patch, updatedAt: new Date() };
      return { affected: 1 };
    },
  };

  const stepRepo = {
    create: (data: Partial<StepRow>): StepRow =>
      ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }) as StepRow,

    save: async (rows: StepRow | StepRow[]): Promise<StepRow[]> => {
      const arr = Array.isArray(rows) ? rows : [rows];
      const saved: StepRow[] = [];
      for (const row of arr) {
        row.id ??= nextId();
        const idx = stepStore.findIndex((r) => r.id === row.id);
        const full: StepRow = {
          ...row,
          updatedAt: new Date(),
          createdAt: row.createdAt ?? new Date(),
        };
        if (idx >= 0) stepStore[idx] = full;
        else stepStore.push(full);
        saved.push(full);
      }
      return saved;
    },

    find: async (opts: {
      where: { intentId: string };
      order?: { stepIndex?: string };
    }): Promise<StepRow[]> => {
      const result = stepStore
        .filter((r) => r.intentId === opts.where.intentId)
        .sort((a, b) => a.stepIndex - b.stepIndex);
      return result;
    },

    update: async (
      where: { id: string },
      patch: Partial<StepRow>
    ): Promise<{ affected: number }> => {
      const idx = stepStore.findIndex((r) => r.id === where.id);
      if (idx < 0) return { affected: 0 };
      stepStore[idx] = { ...stepStore[idx], ...patch, updatedAt: new Date() };
      return { affected: 1 };
    },
  };

  const rebalanceRepo = {
    findOne: async (opts: {
      where: { id?: string; poolId?: string };
    }): Promise<RebalanceRow | null> =>
      rebalanceStore.find(
        (r) =>
          (!opts.where.id || r.id === opts.where.id) &&
          (!opts.where.poolId || r.poolId === opts.where.poolId)
      ) ?? null,
  };

  const getRepository = (entity: unknown) => {
    if (entity === PoolRebalanceIntent) return intentRepo;
    if (entity === PoolRebalanceIntentStep) return stepRepo;
    if (entity === PoolRebalance) return rebalanceRepo;
    throw new Error(`Unknown entity in fake DataSource`);
  };

  const fakeDs: FakeDataSource = {
    getRepository,
    transaction: async <T>(work: (manager: FakeDataSource) => Promise<T>): Promise<T> =>
      work(fakeDs),
    _intentStore: intentStore,
    _stepStore: stepStore,
    _rebalanceStore: rebalanceStore,
  };

  return fakeDs;
}

function makeRebalance(overrides: Partial<RebalanceRow> = {}): RebalanceRow {
  return {
    id: "rb-1",
    poolId: "pool-1",
    status: "executing",
    oldWeights: { A: "0.5", B: "0.5" },
    newWeights: { A: "0.3", B: "0.7" },
    eta: null,
    proposedAt: new Date(),
    executedAt: null,
    proposedEventId: null,
    executedEventId: null,
    createdAt: new Date(),
    ...overrides,
  } as RebalanceRow;
}

function makeTransfers(): PlannedTransfer[] {
  return [
    { source: "A", target: "B", amount: "1000" },
    { source: "C", target: "D", amount: "500" },
  ];
}

function successExecutor(): PoolTransferExecutor {
  const executed = new Set<string>();
  return {
    async executeStep(input) {
      const key = `${input.intentId}:${input.stepIndex}`;
      if (executed.has(key)) {
        return { txReference: `tx-${input.stepIndex}-idempotent` };
      }
      executed.add(key);
      return { txReference: `tx-${input.stepIndex}` };
    },
    async reverseStep(input) {
      return { txReference: `rev-${input.stepIndex}` };
    },
  };
}

function failOnStepExecutor(failStepIndex: number): PoolTransferExecutor {
  const confirmed = new Set<string>();
  return {
    async executeStep(input) {
      if (input.stepIndex === failStepIndex) {
        throw new Error(`step ${input.stepIndex} failed`);
      }
      confirmed.add(`${input.intentId}:${input.stepIndex}`);
      return { txReference: `tx-${input.stepIndex}` };
    },
    async reverseStep(input) {
      return { txReference: `rev-${input.stepIndex}` };
    },
  };
}

function buildService(
  ds: ReturnType<typeof buildFakeDataSource>,
  executor: PoolTransferExecutor,
  logger: CaptureLogger
) {
  return new PoolRebalanceIntentService({
    dataSource: ds as never,
    executor,
    logger,
    now: () => new Date("2026-12-21T10:00:00Z"),
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("PoolRebalanceIntentService", () => {
  describe("createAndExecute — happy path", () => {
    it("reaches 'completed' when all steps succeed", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      const service = buildService(ds, successExecutor(), logger);

      const view = await service.createAndExecute({
        rebalanceId: "rb-1",
        poolId: "pool-1",
        snapshotId: "snap-abc",
        transfers: makeTransfers(),
        totalValue: "10000",
        requestedBy: "op-wallet",
      });

      expect(view.status).toBe("completed");
      expect(view.terminal_reason).toBe("all_steps_confirmed");
      expect(view.steps).toHaveLength(2);
      expect(view.steps.every((s) => s.status === "confirmed")).toBe(true);
    });

    it("stores tx_references on confirmed steps", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      const service = buildService(ds, successExecutor(), logger);

      const view = await service.createAndExecute({
        rebalanceId: "rb-1",
        poolId: "pool-1",
        snapshotId: "snap-abc",
        transfers: makeTransfers(),
        totalValue: "10000",
        requestedBy: "op-wallet",
      });

      expect(view.steps[0].tx_reference).toBe("tx-0");
      expect(view.steps[1].tx_reference).toBe("tx-1");
    });

    it("emits intent_started, step_submitted, step_confirmed and intent_completed events", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      const service = buildService(ds, successExecutor(), logger);

      await service.createAndExecute({
        rebalanceId: "rb-1",
        poolId: "pool-1",
        snapshotId: "snap-abc",
        transfers: makeTransfers(),
        totalValue: "10000",
        requestedBy: "op-wallet",
      });

      expect(logger.eventsOfType("pool_rebalance_intent_started")).toHaveLength(1);
      expect(logger.eventsOfType("pool_rebalance_step_submitted")).toHaveLength(2);
      expect(logger.eventsOfType("pool_rebalance_step_confirmed")).toHaveLength(2);
      expect(logger.eventsOfType("pool_rebalance_intent_completed")).toHaveLength(1);
    });
  });

  describe("createAndExecute — step failure triggers compensation", () => {
    it("reaches 'compensated' when first step fails and no prior steps exist", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      const service = buildService(ds, failOnStepExecutor(0), logger);

      const view = await service.createAndExecute({
        rebalanceId: "rb-1",
        poolId: "pool-1",
        snapshotId: "snap-abc",
        transfers: makeTransfers(),
        totalValue: "10000",
        requestedBy: "op-wallet",
      });

      expect(view.status).toBe("compensated");
      // No steps were submitted before the failure, so nothing to reverse.
      expect(view.terminal_reason).toBe("no_submitted_steps_to_reverse");
    });

    it("reaches 'compensated' after reversing the first confirmed step when second fails", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      const service = buildService(ds, failOnStepExecutor(1), logger);

      const view = await service.createAndExecute({
        rebalanceId: "rb-1",
        poolId: "pool-1",
        snapshotId: "snap-abc",
        transfers: makeTransfers(),
        totalValue: "10000",
        requestedBy: "op-wallet",
      });

      expect(view.status).toBe("compensated");
      const reversedSteps = view.steps.filter((s) => s.status === "reversal_confirmed");
      expect(reversedSteps).toHaveLength(1);
      expect(reversedSteps[0].step_index).toBe(0);
    });

    it("emits compensation_started and compensation_step_reversed audit events", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      const service = buildService(ds, failOnStepExecutor(1), logger);

      await service.createAndExecute({
        rebalanceId: "rb-1",
        poolId: "pool-1",
        snapshotId: "snap-abc",
        transfers: makeTransfers(),
        totalValue: "10000",
        requestedBy: "op-wallet",
      });

      expect(logger.eventsOfType("pool_rebalance_compensation_started")).toHaveLength(1);
      expect(logger.eventsOfType("pool_rebalance_compensation_step_reversed")).toHaveLength(1);
      expect(logger.eventsOfType("pool_rebalance_intent_terminal")).toHaveLength(1);
    });

    it("reaches 'compensation_failed' when reversal itself throws", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      const flakyExecutor: PoolTransferExecutor = {
        async executeStep(input) {
          if (input.stepIndex === 1) throw new Error("step 1 failed");
          return { txReference: `tx-${input.stepIndex}` };
        },
        async reverseStep() {
          throw new Error("reversal failed");
        },
      };
      const service = buildService(ds, flakyExecutor, logger);

      const view = await service.createAndExecute({
        rebalanceId: "rb-1",
        poolId: "pool-1",
        snapshotId: "snap-abc",
        transfers: makeTransfers(),
        totalValue: "10000",
        requestedBy: "op-wallet",
      });

      expect(view.status).toBe("compensation_failed");
      const failedReversals = view.steps.filter((s) => s.status === "reversal_failed");
      expect(failedReversals).toHaveLength(1);
      expect(logger.eventsOfType("pool_rebalance_compensation_step_reversal_failed")).toHaveLength(
        1
      );
    });
  });

  describe("Idempotency — retries do not repeat confirmed transfers", () => {
    it("skips already-confirmed steps on resume", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      let callCount = 0;
      const countingExecutor: PoolTransferExecutor = {
        async executeStep(input) {
          callCount++;
          return { txReference: `tx-${input.stepIndex}-call${callCount}` };
        },
        async reverseStep() {
          return { txReference: null };
        },
      };
      const service = buildService(ds, countingExecutor, logger);

      // First execution reaches completed with 2 calls.
      await service.createAndExecute({
        rebalanceId: "rb-1",
        poolId: "pool-1",
        snapshotId: "snap-abc",
        transfers: makeTransfers(),
        totalValue: "10000",
        requestedBy: "op-wallet",
      });

      const callsAfterFirst = callCount;
      expect(callsAfterFirst).toBe(2); // one per step

      // The intent is now terminal; resume should not call the executor again.
      const intentId = ds._intentStore[0].id;
      await service.resume(intentId);
      expect(callCount).toBe(callsAfterFirst); // no new executor calls
    });

    it("resume of a 'submitted' step confirms it without re-executing", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      let callCount = 0;
      const crashAfterSubmitExecutor: PoolTransferExecutor = {
        async executeStep(input) {
          callCount++;
          return { txReference: `tx-${input.stepIndex}` };
        },
        async reverseStep() {
          return { txReference: null };
        },
      };
      const service = buildService(ds, crashAfterSubmitExecutor, logger);

      // Run once to completion.
      await service.createAndExecute({
        rebalanceId: "rb-1",
        poolId: "pool-1",
        snapshotId: "snap-abc",
        transfers: [{ source: "A", target: "B", amount: "100" }],
        totalValue: "10000",
        requestedBy: "op-wallet",
      });

      // Simulate a crash: manually downgrade step status to 'submitted'
      // (as if the process died after submitStep but before confirmStep).
      const intentId = ds._intentStore[0].id;
      const step = ds._stepStore.find((s) => s.intentId === intentId)!;
      step.status = "submitted";
      step.txReference = "tx-0"; // the reference was already written
      // Reset the intent to 'executing' to trigger the resume path.
      ds._intentStore[0].status = "executing";
      ds._intentStore[0].attemptCount = 1;

      const callsBefore = callCount;
      await service.resume(intentId);
      // No new execute call; the submitted step is confirmed directly.
      expect(callCount).toBe(callsBefore);

      const finalStep = ds._stepStore.find((s) => s.intentId === intentId)!;
      expect(finalStep.status).toBe("confirmed");
      // The original txReference is preserved.
      expect(finalStep.txReference).toBe("tx-0");
    });

    it("resume of a 'compensating' intent continues reversal without restarting", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      let reversalCalls = 0;
      const countingExecutor: PoolTransferExecutor = {
        async executeStep(input) {
          return { txReference: `tx-${input.stepIndex}` };
        },
        async reverseStep(input) {
          reversalCalls++;
          return { txReference: `rev-${input.stepIndex}` };
        },
      };
      const service = buildService(ds, countingExecutor, logger);

      // First run: second step fails → compensating
      let calls = 0;
      const failSecondExecutor: PoolTransferExecutor = {
        async executeStep(input) {
          calls++;
          if (input.stepIndex === 1) throw new Error("step 1 fails");
          return { txReference: `tx-${input.stepIndex}` };
        },
        async reverseStep() {
          throw new Error("reversal crashes mid-way");
        },
      };
      const failService = buildService(ds, failSecondExecutor, logger);
      await failService.createAndExecute({
        rebalanceId: "rb-1",
        poolId: "pool-1",
        snapshotId: "snap-abc",
        transfers: makeTransfers(),
        totalValue: "10000",
        requestedBy: "op-wallet",
      });

      const intentId = ds._intentStore[0].id;
      // Simulate a crash mid-compensation: reset intent to 'compensating'.
      ds._intentStore[0].status = "compensating";
      // The first step's reversal has already failed; the service was
      // mid-compensation when it crashed. Resume should retry reversal_failed steps.
      const step0 = ds._stepStore.find((s) => s.intentId === intentId && s.stepIndex === 0)!;
      // Step 0 is in reversal_failed from the first run.
      expect(step0.status).toBe("reversal_failed");

      // Now resume with a healthy executor.
      await service.resume(intentId);
      expect(reversalCalls).toBe(1); // only step 0 needed reversal
      const finalStep0 = ds._stepStore.find((s) => s.intentId === intentId && s.stepIndex === 0)!;
      expect(finalStep0.status).toBe("reversal_confirmed");
    });
  });

  describe("Max attempts — permanent failure after MAX_ATTEMPT_COUNT", () => {
    it("transitions to 'failed' after exceeding MAX_ATTEMPT_COUNT", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      const alwaysFailExecutor: PoolTransferExecutor = {
        async executeStep() {
          throw new Error("always fails");
        },
        async reverseStep() {
          return { txReference: null };
        },
      };
      const service = buildService(ds, alwaysFailExecutor, logger);

      await service.createAndExecute({
        rebalanceId: "rb-1",
        poolId: "pool-1",
        snapshotId: "snap-abc",
        transfers: makeTransfers(),
        totalValue: "10000",
        requestedBy: "op-wallet",
      });

      const intentId = ds._intentStore[0].id;

      // Force attemptCount to the threshold and reset to a non-terminal status
      // to simulate what the recovery worker sees after 5 failed attempts.
      ds._intentStore[0].attemptCount = 5;
      ds._intentStore[0].status = "pending";

      const view = await service.resume(intentId);
      expect(view.status).toBe("failed");
      expect(view.terminal_reason).toBe("max_attempts_exceeded");
    });
  });

  describe("Operator visibility — listIntents and getIntent", () => {
    it("listIntents returns paginated intents for a pool", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      const service = buildService(ds, successExecutor(), logger);

      await service.createAndExecute({
        rebalanceId: "rb-1",
        poolId: "pool-1",
        snapshotId: "snap-abc",
        transfers: makeTransfers(),
        totalValue: "10000",
        requestedBy: "op-wallet",
      });

      const page = await service.listIntents({ poolId: "pool-1" });
      expect(page.total).toBe(1);
      expect(page.entries[0].pool_id).toBe("pool-1");
      expect(page.entries[0].status).toBe("completed");
    });

    it("getIntent returns step-level detail", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      const service = buildService(ds, successExecutor(), logger);

      const created = await service.createAndExecute({
        rebalanceId: "rb-1",
        poolId: "pool-1",
        snapshotId: "snap-abc",
        transfers: makeTransfers(),
        totalValue: "10000",
        requestedBy: "op-wallet",
      });

      const fetched = await service.getIntent(created.id);
      expect(fetched.steps).toHaveLength(2);
      expect(fetched.steps[0].source).toBe("A");
      expect(fetched.steps[1].source).toBe("C");
    });

    it("getIntent throws 404 for unknown id", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      const service = buildService(ds, successExecutor(), logger);

      await expect(service.getIntent("does-not-exist")).rejects.toMatchObject({
        code: "INTENT_NOT_FOUND",
        statusCode: 404,
      });
    });
  });

  describe("Pre-conditions", () => {
    it("throws REBALANCE_NOT_FOUND when source proposal does not exist", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([]); // no rebalances
      const service = buildService(ds, successExecutor(), logger);

      await expect(
        service.createAndExecute({
          rebalanceId: "rb-missing",
          poolId: "pool-1",
          snapshotId: "snap-abc",
          transfers: makeTransfers(),
          totalValue: "10000",
          requestedBy: "op-wallet",
        })
      ).rejects.toMatchObject({ code: "REBALANCE_NOT_FOUND" });
    });

    it("throws REBALANCE_NOT_EXECUTING when proposal is still pending", async () => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance({ status: "pending" })]);
      const service = buildService(ds, successExecutor(), logger);

      await expect(
        service.createAndExecute({
          rebalanceId: "rb-1",
          poolId: "pool-1",
          snapshotId: "snap-abc",
          transfers: makeTransfers(),
          totalValue: "10000",
          requestedBy: "op-wallet",
        })
      ).rejects.toMatchObject({ code: "REBALANCE_NOT_EXECUTING" });
    });
  });

  describe("Terminal states are truly terminal", () => {
    const terminalStatuses: PoolRebalanceIntentStatus[] = [
      "completed",
      "compensated",
      "compensation_failed",
      "failed",
    ];

    test.each(terminalStatuses)("resume on '%s' intent is a no-op", async (terminalStatus) => {
      const logger = new CaptureLogger();
      const ds = buildFakeDataSource([makeRebalance()]);
      let executeCalls = 0;
      const countingExecutor: PoolTransferExecutor = {
        async executeStep() {
          executeCalls++;
          return { txReference: "tx" };
        },
        async reverseStep() {
          return { txReference: null };
        },
      };
      const service = buildService(ds, countingExecutor, logger);

      // Seed a terminal intent directly.
      const intent: IntentRow = {
        id: "intent-terminal",
        rebalanceId: "rb-1",
        poolId: "pool-1",
        status: terminalStatus,
        snapshotId: "snap-abc",
        transfersPayload: makeTransfers(),
        totalValue: "10000",
        requestedBy: "op-wallet",
        terminalReason: "seeded",
        attemptCount: 1,
        lastAttemptedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      } as IntentRow;
      ds._intentStore.push(intent);

      await service.resume("intent-terminal");
      expect(executeCalls).toBe(0); // executor not called on terminal intents
    });
  });
});
