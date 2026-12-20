import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import express from "express";
import request from "supertest";
import {
  FilePoolRebalanceIntentStore,
  InMemoryPoolRebalanceIntentStore,
  PoolRebalanceIntentService,
  type PoolRebalanceStepProvider,
} from "../../src/services/pool-rebalance-intent.service";
import { createAdminPoolRebalancesRouter } from "../../src/routes/admin/pool-rebalances.routes";
import type { PoolRebalancePlanService } from "../../src/services/pool-rebalance-plan.service";
import type { AppLogger } from "../../src/observability/logger";

const silentLogger: AppLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  child: () => silentLogger,
};

describe("Atomic pool rebalance intent and compensation (#901)", () => {
  it("retries transient provider failures without repeating already-succeeded transfers", async () => {
    const executedKeys: string[] = [];
    let step1Calls = 0;

    const provider: PoolRebalanceStepProvider = {
      executeTransfer: async (step) => {
        executedKeys.push(`${step.stepIndex}:${step.idempotencyKey}`);
        if (step.stepIndex === 1) {
          step1Calls += 1;
          if (step1Calls === 1) {
            throw Object.assign(new Error("RPC transient timeout"), { retryable: true });
          }
        }
        return { txReference: `tx-step-${step.stepIndex}` };
      },
      compensateTransfer: jest.fn(),
    };

    const service = new PoolRebalanceIntentService({
      store: new InMemoryPoolRebalanceIntentStore(),
      provider,
      maxStepRetries: 3,
      logger: silentLogger,
    });

    const intent = await service.createIntent({
      rebalanceId: "reb-1",
      poolId: "pool-1",
      snapshotId: "snap-1",
      requestedBy: "admin-1",
      transfers: [
        { source: "A", target: "B", amount: "1000" },
        { source: "C", target: "D", amount: "2000" },
      ],
    });

    const outcome = await service.executeIntent(intent.intentId);
    expect(outcome.status).toBe("completed");
    expect(outcome.requiresOperatorAction).toBe(false);
    expect(outcome.succeededSteps).toBe(2);

    // Step 0 executed once, step 1 retried once -> total 3 calls, step 0 never repeated
    expect(executedKeys.filter((k) => k.startsWith("0:"))).toHaveLength(1);
    expect(executedKeys.filter((k) => k.startsWith("1:"))).toHaveLength(2);

    // Re-executing a completed intent is a strict no-op (zero additional transfers)
    const rerun = await service.executeIntent(intent.intentId);
    expect(rerun.status).toBe("completed");
    expect(executedKeys).toHaveLength(3);
  });

  it("compensates previously succeeded steps in reverse order on provider failure and audits compensation", async () => {
    const compensatedOrder: number[] = [];

    const provider: PoolRebalanceStepProvider = {
      executeTransfer: async (step) => {
        if (step.stepIndex === 2) {
          throw new Error("Contract rejected step 2: insufficient pool liquidity");
        }
        return { txReference: `tx-fwd-${step.stepIndex}` };
      },
      compensateTransfer: async (step) => {
        compensatedOrder.push(step.stepIndex);
        return { txReference: `tx-comp-${step.stepIndex}` };
      },
    };

    const service = new PoolRebalanceIntentService({
      provider,
      maxStepRetries: 1,
      logger: silentLogger,
    });

    const intent = await service.createIntent({
      rebalanceId: "reb-partial",
      poolId: "pool-2",
      snapshotId: "snap-2",
      requestedBy: "admin-1",
      transfers: [
        { source: "A", target: "B", amount: "100" },
        { source: "B", target: "C", amount: "200" },
        { source: "C", target: "D", amount: "300" },
      ],
    });

    const outcome = await service.executeIntent(intent.intentId);

    // Never a silent partial failure: explicitly compensated with reverse order (1 then 0)
    expect(outcome.status).toBe("compensated");
    expect(outcome.requiresOperatorAction).toBe(false);
    expect(outcome.compensatedSteps).toBe(2);
    expect(outcome.failedSteps).toBe(1);
    expect(outcome.uncompensatedSteps).toEqual([]);
    expect(compensatedOrder).toEqual([1, 0]);

    const actions = outcome.auditTrail.map((a) => a.action);
    expect(actions).toContain("compensation_started");
    expect(actions.filter((a) => a === "step_compensated")).toHaveLength(2);
    expect(actions).toContain("intent_compensated");
  });

  it("surfaces explicit operator-actionable compensation_failed when compensation itself fails", async () => {
    const provider: PoolRebalanceStepProvider = {
      executeTransfer: async (step) => {
        if (step.stepIndex === 1) throw new Error("Step 1 hard revert");
        return { txReference: "tx-fwd-0" };
      },
      compensateTransfer: async () => {
        throw new Error("Compensation RPC rejected");
      },
    };

    const service = new PoolRebalanceIntentService({
      provider,
      maxStepRetries: 1,
      logger: silentLogger,
    });

    const intent = await service.createIntent({
      rebalanceId: "reb-comp-fail",
      poolId: "pool-3",
      snapshotId: "snap-3",
      requestedBy: "admin-1",
      transfers: [
        { source: "A", target: "B", amount: "500" },
        { source: "B", target: "C", amount: "600" },
      ],
    });

    const outcome = await service.executeIntent(intent.intentId);
    expect(outcome.status).toBe("compensation_failed");
    expect(outcome.requiresOperatorAction).toBe(true);
    expect(outcome.uncompensatedSteps).toHaveLength(1);
    expect(outcome.uncompensatedSteps[0].stepIndex).toBe(0);

    // Exposed via admin outcomes endpoint
    const app = express();
    app.use(
      "/admin/pools",
      createAdminPoolRebalancesRouter({} as PoolRebalancePlanService, service)
    );

    const res = await request(app).get(`/admin/pools/rebalance-intents/${intent.intentId}`);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("compensation_failed");
    expect(res.body.data.requiresOperatorAction).toBe(true);
  });

  it("resumes cleanly across worker restarts without repeating already-committed transfers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ss-rebalance-intent-"));
    const stateFile = join(dir, "intents.json");

    try {
      const executedStepIndices: number[] = [];

      // First worker runs step 0, then crashes before step 1 executes
      const store1 = new FilePoolRebalanceIntentStore(stateFile);
      const crashingProvider: PoolRebalanceStepProvider = {
        executeTransfer: async (step) => {
          executedStepIndices.push(step.stepIndex);
          if (step.stepIndex === 0) {
            return { txReference: "tx-step-0" };
          }
          throw new Error("SIMULATED_PROCESS_CRASH");
        },
        compensateTransfer: async () => {
          throw new Error("SIMULATED_CRASH_DURING_COMPENSATION");
        },
      };

      const worker1 = new PoolRebalanceIntentService({
        store: store1,
        provider: crashingProvider,
        maxStepRetries: 1,
        logger: silentLogger,
      });

      const created = await worker1.createIntent({
        intentId: "intent-restart-1",
        rebalanceId: "reb-restart",
        poolId: "pool-restart",
        snapshotId: "snap-restart",
        requestedBy: "admin-1",
        transfers: [
          { source: "X", target: "Y", amount: "100" },
          { source: "Y", target: "Z", amount: "200" },
        ],
      });

      // Manually simulate crash right after step 0 persisted (intent still in 'executing' state)
      created.status = "executing";
      created.steps[0].status = "succeeded";
      created.steps[0].txReference = "tx-step-0";
      await store1.save(created);

      // Fresh worker 2 boots from disk store and resumes the intent
      const store2 = new FilePoolRebalanceIntentStore(stateFile);
      const healthyProvider: PoolRebalanceStepProvider = {
        executeTransfer: async (step) => {
          executedStepIndices.push(step.stepIndex);
          return { txReference: `tx-resumed-${step.stepIndex}` };
        },
        compensateTransfer: jest.fn(),
      };

      const worker2 = new PoolRebalanceIntentService({
        store: store2,
        provider: healthyProvider,
        maxStepRetries: 2,
        logger: silentLogger,
      });

      const resumedOutcome = await worker2.executeIntent("intent-restart-1");
      expect(resumedOutcome.status).toBe("completed");
      expect(resumedOutcome.succeededSteps).toBe(2);
      // Step 0 was NOT repeated on restart; only step 1 executed!
      expect(executedStepIndices).toEqual([1]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
