/**
 * Tests for the pool rebalance intent routes (issue #901).
 *
 * Verifies:
 *   - GET  /:poolId/rebalances/intents        — paginated intent list
 *   - GET  /:poolId/rebalances/intents/:id    — single intent with steps
 *   - Terminal outcomes (completed, compensated, compensation_failed) are
 *     visible through the API
 *   - Pool-mismatch returns 404
 *   - Invalid status filter returns 400
 */
import { Router } from "express";
import express from "express";
import request from "supertest";
import { createAdminPoolRebalancesRouter } from "../src/routes/admin/pool-rebalances.routes";
import type {
  PoolRebalanceIntentService,
  RebalanceIntentView,
  ListRebalanceIntentsPage,
} from "../src/services/pool-rebalance-intent.service";
import type { PoolRebalancePlanService } from "../src/services/pool-rebalance-plan.service";
import type { PoolRebalanceIntentStatus } from "../src/models/PoolRebalanceIntent.model";
import { ServiceError } from "../src/utils/service-error";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeIntentView(
  overrides: Partial<RebalanceIntentView> = {}
): RebalanceIntentView {
  return {
    id: "intent-1",
    rebalance_id: "rb-1",
    pool_id: "pool-abc",
    status: "completed",
    snapshot_id: "snap-xyz",
    transfers: [{ source: "A", target: "B", amount: "1000" }],
    total_value: "10000",
    requested_by: "op-wallet",
    terminal_reason: "all_steps_confirmed",
    attempt_count: 1,
    last_attempted_at: "2026-12-21T10:00:00.000Z",
    created_at: "2026-12-21T09:55:00.000Z",
    updated_at: "2026-12-21T10:00:00.000Z",
    steps: [
      {
        step_index: 0,
        source: "A",
        target: "B",
        amount: "1000",
        status: "confirmed",
        tx_reference: "tx-0",
        reversal_tx_reference: null,
        error_message: null,
      },
    ],
    ...overrides,
  };
}

function buildApp(intentService: Partial<PoolRebalanceIntentService>) {
  // Minimal plan service stub (dry-run / execute not under test here)
  const planService = {
    dryRun: jest.fn(),
    execute: jest.fn(),
  } as unknown as PoolRebalancePlanService;

  const router = createAdminPoolRebalancesRouter(
    planService,
    intentService as PoolRebalanceIntentService
  );

  const app = express();
  app.use(express.json());
  app.use("/admin/pools", router);
  // Map ServiceError to HTTP status (matches existing admin error handling)
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      const se = err as { statusCode?: number; code?: string; message?: string; status?: number };
      const status = se.statusCode ?? se.status ?? 500;
      res.status(status).json({ success: false, error: { code: se.code, message: se.message } });
    }
  );

  return app;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("GET /admin/pools/:poolId/rebalances/intents", () => {
  it("returns a paginated list of intents for the pool", async () => {
    const page: ListRebalanceIntentsPage = {
      entries: [makeIntentView()],
      total: 1,
      page: 1,
      limit: 20,
    };
    const intentService = {
      listIntents: jest.fn().mockResolvedValue(page),
      getIntent: jest.fn(),
    };
    const app = buildApp(intentService);

    const res = await request(app).get("/admin/pools/pool-abc/rebalances/intents");
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.total).toBe(1);
    expect(res.body.data.entries[0].id).toBe("intent-1");
    expect(intentService.listIntents).toHaveBeenCalledWith(
      expect.objectContaining({ poolId: "pool-abc" })
    );
  });

  it("forwards valid status filter to the service", async () => {
    const intentService = {
      listIntents: jest.fn().mockResolvedValue({ entries: [], total: 0, page: 1, limit: 20 }),
      getIntent: jest.fn(),
    };
    const app = buildApp(intentService);

    await request(app).get(
      "/admin/pools/pool-abc/rebalances/intents?status=compensation_failed"
    );
    expect(intentService.listIntents).toHaveBeenCalledWith(
      expect.objectContaining({ status: "compensation_failed" })
    );
  });

  it("rejects an invalid status filter with 400", async () => {
    const intentService = {
      listIntents: jest.fn(),
      getIntent: jest.fn(),
    };
    const app = buildApp(intentService);

    const res = await request(app).get(
      "/admin/pools/pool-abc/rebalances/intents?status=invalid_value"
    );
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_STATUS_FILTER");
  });

  it("returns all terminal outcome types for operator visibility", async () => {
    const terminalStatuses: PoolRebalanceIntentStatus[] = [
      "completed",
      "compensated",
      "compensation_failed",
      "failed",
    ];

    for (const status of terminalStatuses) {
      const intentService = {
        listIntents: jest.fn().mockResolvedValue({
          entries: [makeIntentView({ status, terminal_reason: "test" })],
          total: 1,
          page: 1,
          limit: 20,
        }),
        getIntent: jest.fn(),
      };
      const app = buildApp(intentService);

      const res = await request(app).get("/admin/pools/pool-abc/rebalances/intents");
      expect(res.status).toBe(200);
      expect(res.body.data.entries[0].status).toBe(status);
    }
  });
});

describe("GET /admin/pools/:poolId/rebalances/intents/:intentId", () => {
  it("returns a single intent with per-step detail", async () => {
    const view = makeIntentView();
    const intentService = {
      listIntents: jest.fn(),
      getIntent: jest.fn().mockResolvedValue(view),
    };
    const app = buildApp(intentService);

    const res = await request(app).get(
      "/admin/pools/pool-abc/rebalances/intents/intent-1"
    );
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe("intent-1");
    expect(res.body.data.steps).toHaveLength(1);
    expect(res.body.data.steps[0].tx_reference).toBe("tx-0");
  });

  it("returns 404 when the intent does not belong to the requested pool", async () => {
    const view = makeIntentView({ pool_id: "pool-different" });
    const intentService = {
      listIntents: jest.fn(),
      getIntent: jest.fn().mockResolvedValue(view),
    };
    const app = buildApp(intentService);

    const res = await request(app).get(
      "/admin/pools/pool-abc/rebalances/intents/intent-1"
    );
    expect(res.status).toBe(404);
  });

  it("propagates 404 from intentService when intent does not exist", async () => {
    const intentService = {
      listIntents: jest.fn(),
      getIntent: jest
        .fn()
        .mockRejectedValue(new ServiceError("INTENT_NOT_FOUND", "Not found", 404)),
    };
    const app = buildApp(intentService);

    const res = await request(app).get(
      "/admin/pools/pool-abc/rebalances/intents/no-such-intent"
    );
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("INTENT_NOT_FOUND");
  });

  it("exposes terminal_reason on compensation_failed intents", async () => {
    const view = makeIntentView({
      status: "compensation_failed",
      terminal_reason: "one_or_more_reversals_failed",
      steps: [
        {
          step_index: 0,
          source: "A",
          target: "B",
          amount: "1000",
          status: "reversal_failed",
          tx_reference: "tx-0",
          reversal_tx_reference: null,
          error_message: "reversal rejected by contract",
        },
      ],
    });
    const intentService = {
      listIntents: jest.fn(),
      getIntent: jest.fn().mockResolvedValue(view),
    };
    const app = buildApp(intentService);

    const res = await request(app).get(
      "/admin/pools/pool-abc/rebalances/intents/intent-1"
    );
    expect(res.status).toBe(200);
    expect(res.body.data.terminal_reason).toBe("one_or_more_reversals_failed");
    expect(res.body.data.steps[0].status).toBe("reversal_failed");
    expect(res.body.data.steps[0].error_message).toBe("reversal rejected by contract");
  });
});
