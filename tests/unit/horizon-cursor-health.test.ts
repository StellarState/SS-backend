import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import express from "express";
import request from "supertest";
import {
  FileHorizonCursorCheckpointStore,
  HorizonCursorHealthGuard,
  InMemoryHorizonCursorCheckpointStore,
  type HorizonPageRecord,
  type HorizonPageResponse,
} from "../../src/services/stellar/horizon-cursor-health.service";
import { ReconcilePendingStellarStateWorker } from "../../src/workers/reconcile-pending-stellar-state.worker";
import { WorkerHealthRegistry } from "../../src/observability/worker-health";
import { createWorkerHealthRouter } from "../../src/routes/admin/worker-health.routes";
import type { AppLogger } from "../../src/observability/logger";

const silentLogger: AppLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  child: () => silentLogger,
};

describe("Horizon pagination cursor health checks (#888)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("advances monotonically, persists last verified ledger, and computes checkpoint lag", async () => {
    const store = new InMemoryHorizonCursorCheckpointStore();
    const guard = new HorizonCursorHealthGuard({
      store,
      logger: silentLogger,
      lagAlertThresholdLedgers: 50,
    });

    const p1 = await guard.validateAndAdvancePage("payments", {
      records: [
        { pagingToken: "100000000001", ledger: 500, txHash: "tx1" },
        { pagingToken: "100000000002", ledger: 501, txHash: "tx2" },
      ],
      nextCursor: "100000000002",
      latestLedger: 510,
    });

    expect(p1.accepted).toBe(true);
    expect(p1.records).toHaveLength(2);
    expect(p1.checkpoint.lastVerifiedCursor).toBe("100000000002");
    expect(p1.checkpoint.lastVerifiedLedger).toBe(501);

    let diag = await guard.getDiagnostic("payments");
    expect(diag.status).toBe("healthy");
    expect(diag.checkpointLagLedgers).toBe(9);

    // Advance with tip further ahead -> operator sees lagging status and exact lag
    const p2 = await guard.validateAndAdvancePage("payments", {
      records: [{ pagingToken: "100000000005", ledger: 502, txHash: "tx3" }],
      nextCursor: "100000000005",
      latestLedger: 620,
    });
    expect(p2.accepted).toBe(true);

    diag = await guard.getDiagnostic("payments");
    expect(diag.status).toBe("lagging");
    expect(diag.lastVerifiedLedger).toBe(502);
    expect(diag.latestObservedLedger).toBe(620);
    expect(diag.checkpointLagLedgers).toBe(118);

    const metrics = (await guard.renderPrometheusMetrics()).join("\n");
    expect(metrics).toContain('horizon_cursor_checkpoint_lag_ledgers{stream="payments"} 118');
    expect(metrics).toContain('horizon_cursor_quarantined{stream="payments"} 0');
  });

  it("quarantines repeated pages without advancing the verified checkpoint", async () => {
    const guard = new HorizonCursorHealthGuard({ logger: silentLogger });

    await guard.validateAndAdvancePage("payments", {
      records: [{ pagingToken: "2000", ledger: 100 }],
      nextCursor: "2000",
      latestLedger: 100,
    });

    // Horizon repeats the already-verified cursor/page
    const repeated = await guard.validateAndAdvancePage("payments", {
      records: [{ pagingToken: "2000", ledger: 100 }],
      nextCursor: "2000",
      latestLedger: 101,
    });

    expect(repeated.accepted).toBe(false);
    expect(repeated.records).toEqual([]);
    expect(repeated.checkpoint.quarantined).toBe(true);
    expect(repeated.checkpoint.quarantineReason).toBe("REPEATED_PAGE");
    expect(repeated.checkpoint.lastVerifiedCursor).toBe("2000");
    expect(repeated.checkpoint.lastVerifiedLedger).toBe(100);

    const diag = await guard.getDiagnostic("payments");
    expect(diag.status).toBe("quarantined");
    expect(diag.quarantineReason).toBe("REPEATED_PAGE");
  });

  it("quarantines reversed cursors and reversed ledgers immediately", async () => {
    const guard = new HorizonCursorHealthGuard({ logger: silentLogger });

    await guard.validateAndAdvancePage("stream-a", {
      records: [{ pagingToken: "5000", ledger: 200 }],
      nextCursor: "5000",
      latestLedger: 200,
    });

    const reversedCursor = await guard.validateAndAdvancePage("stream-a", {
      records: [{ pagingToken: "4999", ledger: 200 }],
      nextCursor: "4999",
    });
    expect(reversedCursor.accepted).toBe(false);
    expect(reversedCursor.checkpoint.quarantined).toBe(true);
    expect(reversedCursor.checkpoint.quarantineReason).toBe("REVERSED_CURSOR");
    expect(reversedCursor.checkpoint.lastVerifiedCursor).toBe("5000");

    // Reversed ledger with increasing cursor
    await guard.validateAndAdvancePage("stream-b", {
      records: [{ pagingToken: "5000", ledger: 200 }],
      nextCursor: "5000",
    });
    const reversedLedger = await guard.validateAndAdvancePage("stream-b", {
      records: [{ pagingToken: "5001", ledger: 199 }],
      nextCursor: "5001",
    });
    expect(reversedLedger.accepted).toBe(false);
    expect(reversedLedger.checkpoint.quarantined).toBe(true);
    expect(reversedLedger.checkpoint.quarantineReason).toBe("REVERSED_LEDGER");
    expect(reversedLedger.checkpoint.lastVerifiedLedger).toBe(200);
  });

  it("retries bounded transient failures from the exact last verified cursor without skipping any records", async () => {
    const guard = new HorizonCursorHealthGuard({
      logger: silentLogger,
      maxRetries: 3,
      retryDelayMs: 0,
    });

    // Seed initial checkpoint
    await guard.validateAndAdvancePage("payments", {
      records: [{ pagingToken: "100", ledger: 10 }],
      nextCursor: "100",
      latestLedger: 12,
    });

    const requestedCursors: Array<string | null> = [];
    let call = 0;

    const result = await guard.fetchWithBoundedRetry("payments", async (cursor) => {
      requestedCursors.push(cursor);
      call += 1;
      if (call < 3) {
        throw new Error("Horizon 503 temporary outage");
      }
      return {
        records: [
          { pagingToken: "101", ledger: 11, txHash: "tx-101" },
          { pagingToken: "102", ledger: 12, txHash: "tx-102" },
        ],
        nextCursor: "102",
        latestLedger: 12,
      };
    });

    expect(result.outcome).toBe("advanced");
    expect(result.attempts).toBe(3);
    expect(requestedCursors).toEqual(["100", "100", "100"]);
    expect(result.records.map((r) => r.pagingToken)).toEqual(["101", "102"]);
    expect(result.checkpoint.lastVerifiedCursor).toBe("102");
    expect(result.checkpoint.totalRetries).toBe(2);
  });

  it("preserves persisted checkpoint and quarantine state across worker restarts without skipping records", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ss-horizon-cursor-"));
    const checkpointFile = join(tempDir, "cursor-checkpoint.json");

    try {
      const observedRecords: HorizonPageRecord[] = [];
      const pagesByCursor = new Map<string | null, HorizonPageResponse>([
        [
          null,
          {
            records: [
              { pagingToken: "1000", ledger: 50, txHash: "tx-a" },
              { pagingToken: "1001", ledger: 51, txHash: "tx-b" },
            ],
            nextCursor: "1001",
            latestLedger: 55,
          },
        ],
        [
          "1001",
          {
            records: [{ pagingToken: "1002", ledger: 52, txHash: "tx-c" }],
            nextCursor: "1002",
            latestLedger: 55,
          },
        ],
      ]);

      const makeWorker = () => {
        const store = new FileHorizonCursorCheckpointStore(checkpointFile);
        const guard = new HorizonCursorHealthGuard({
          store,
          logger: silentLogger,
          maxRetries: 2,
          retryDelayMs: 0,
        });
        return new ReconcilePendingStellarStateWorker({
          repository: { findPendingCandidates: async () => [] },
          paymentVerifier: { verifyPayment: jest.fn() },
          horizonCursorHealth: guard,
          horizonStreamKey: "horizon-payments",
          fetchHorizonPage: async (cursor) => {
            const page = pagesByCursor.get(cursor);
            if (!page) {
              return { records: [], nextCursor: cursor, latestLedger: 55 };
            }
            return page;
          },
          onHorizonRecords: async (records) => {
            observedRecords.push(...records);
          },
          config: {
            enabled: true,
            intervalMs: 30_000,
            batchSize: 10,
            gracePeriodMs: 0,
            maxRuntimeMs: 5_000,
          },
          logger: silentLogger,
        });
      };

      // Worker instance 1 processes page 1, then stops (simulating restart)
      const worker1 = makeWorker();
      const tick1 = await worker1.runTick();
      expect(tick1.horizonCursorResult?.outcome).toBe("advanced");
      expect(tick1.horizonCursorResult?.checkpoint.lastVerifiedCursor).toBe("1001");
      expect(tick1.horizonCursorResult?.checkpoint.lastVerifiedLedger).toBe(51);

      // Brand-new Worker instance 2 starts from disk checkpoint and resumes at "1001"
      const worker2 = makeWorker();
      const tick2 = await worker2.runTick();
      expect(tick2.horizonCursorResult?.outcome).toBe("advanced");
      expect(tick2.horizonCursorResult?.checkpoint.lastVerifiedCursor).toBe("1002");
      expect(tick2.horizonCursorResult?.checkpoint.lastVerifiedLedger).toBe(52);

      // Zero duplicates and zero skipped records across restart
      expect(observedRecords.map((r) => r.pagingToken)).toEqual(["1000", "1001", "1002"]);

      const diagnostics = await worker2.getCursorDiagnostics();
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0].lastVerifiedLedger).toBe(52);
      expect(diagnostics[0].checkpointLagLedgers).toBe(3);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("exposes operator lag and quarantine diagnostics on admin worker-health routes and supports quarantine release", async () => {
    const registry = new WorkerHealthRegistry();
    registry.register("stellar-reconciliation", 120);
    registry.recordSuccess("stellar-reconciliation");

    const guard = new HorizonCursorHealthGuard({
      logger: silentLogger,
      lagAlertThresholdLedgers: 20,
    });

    await guard.validateAndAdvancePage("horizon-payments", {
      records: [{ pagingToken: "500", ledger: 100 }],
      nextCursor: "500",
      latestLedger: 135,
    });

    const app = express();
    app.use(express.json());
    app.use("/admin/workers/health", createWorkerHealthRouter(registry, guard));

    // Healthy/lagging (not quarantined) -> 200 with lag visible
    const lagRes = await request(app).get("/admin/workers/health");
    expect(lagRes.status).toBe(200);
    expect(lagRes.body.data.horizonCursors).toHaveLength(1);
    expect(lagRes.body.data.horizonCursors[0].checkpointLagLedgers).toBe(35);
    expect(lagRes.body.data.horizonCursors[0].status).toBe("lagging");

    // Trigger quarantine with reversed cursor -> returns 503 with quarantine metadata
    await guard.validateAndAdvancePage("horizon-payments", {
      records: [{ pagingToken: "499", ledger: 100 }],
      nextCursor: "499",
    });

    const quarantinedRes = await request(app).get("/admin/workers/health/horizon-cursors");
    expect(quarantinedRes.status).toBe(503);
    expect(quarantinedRes.body.success).toBe(false);
    expect(quarantinedRes.body.data.cursors[0].quarantined).toBe(true);
    expect(quarantinedRes.body.data.cursors[0].quarantineReason).toBe("REVERSED_CURSOR");

    // Operator releases quarantine -> resumes cleanly from last verified cursor ("500")
    const releaseRes = await request(app).post(
      "/admin/workers/health/horizon-cursors/horizon-payments/release"
    );
    expect(releaseRes.status).toBe(200);
    expect(releaseRes.body.data.checkpoint.quarantined).toBe(false);
    expect(releaseRes.body.data.checkpoint.lastVerifiedCursor).toBe("500");
  });
});
