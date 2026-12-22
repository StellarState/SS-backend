import { Router, type NextFunction, type Request, type Response } from "express";
import type { PoolRebalancePlanService } from "@/services/pool-rebalance-plan.service";
import type { PoolRebalanceIntentService } from "@/services/pool-rebalance-intent.service";
import type { AuthenticatedRequest } from "@/types/auth";
import { ServiceError } from "@/utils/service-error";
import { PublicAppError } from "@/utils/http-error";
import { logger } from "@/observability/logger";
import type { PoolRebalanceIntentStatus } from "@/models/PoolRebalanceIntent.model";

/**
 * Admin pool rebalance review and intent management (issues #900, #901).
 * Mounted under /admin/pools, so the admin router's IP whitelist and
 * admin-role gate apply.
 *
 * GET  /:poolId/rebalances/dry-run?total_value=<int>
 *      Read-only report: transfers, limit checks and a snapshot_id.
 * POST /:poolId/rebalances/:rebalanceId/execute
 *      Body { snapshot_id, total_value }. Rejected with 409 REBALANCE_STALE
 *      when the snapshot no longer matches the live proposal.
 *
 * --- Intent / compensation visibility (issue #901) ---
 * GET  /:poolId/rebalances/intents
 *      List intents for a pool, optionally filtered by status.
 * GET  /:poolId/rebalances/intents/:intentId
 *      Single intent with per-step detail — exposes terminal outcomes.
 */
export function createAdminPoolRebalancesRouter(
  planService: PoolRebalancePlanService,
  intentService?: PoolRebalanceIntentService
): Router {
  const router = Router();

  const toPublic = (error: unknown): unknown =>
    error instanceof ServiceError
      ? new PublicAppError(error.statusCode, error.message, error.code, error.details)
      : error;

  // ── Dry-run ──────────────────────────────────────────────────────────────

  router.get(
    "/:poolId/rebalances/dry-run",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const report = await planService.dryRun(String(req.params.poolId), req.query.total_value);
        res.status(200).json({ success: true, data: report });
      } catch (error) {
        next(toPublic(error));
      }
    }
  );

  // ── Snapshot-bound execution ──────────────────────────────────────────────

  router.post(
    "/:poolId/rebalances/:rebalanceId/execute",
    async (req: Request, res: Response, next: NextFunction) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const requestedBy = (req as AuthenticatedRequest).user?.stellarAddress ?? "admin-key";
      try {
        const receipt = await planService.execute({
          poolId: String(req.params.poolId),
          rebalanceId: String(req.params.rebalanceId),
          snapshotId: body.snapshot_id,
          totalValue: body.total_value,
          requestedBy,
        });
        logger.info("Admin submitted pool rebalance", {
          pool_id: receipt.pool_id,
          rebalance_id: receipt.rebalance_id,
          snapshot_id: receipt.snapshot_id,
          requested_by: requestedBy,
        });
        res.status(202).json({ success: true, data: receipt });
      } catch (error) {
        if (error instanceof ServiceError) {
          logger.warn("Admin pool rebalance execution refused", {
            pool_id: String(req.params.poolId),
            rebalance_id: String(req.params.rebalanceId),
            code: error.code,
            requested_by: requestedBy,
          });
        }
        next(toPublic(error));
      }
    }
  );

  // ── Intent list (operator visibility into terminal outcomes) ─────────────

  if (intentService) {
    router.get(
      "/:poolId/rebalances/intents",
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const rawPage = Number(req.query.page ?? 1);
          const rawLimit = Number(req.query.limit ?? 20);
          const rawStatus = req.query.status as string | undefined;

          const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
          const limit =
            Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 20;

          const validStatuses = new Set<string>([
            "pending",
            "executing",
            "completed",
            "compensating",
            "compensated",
            "compensation_failed",
            "failed",
          ]);
          if (rawStatus !== undefined && !validStatuses.has(rawStatus)) {
            throw new ServiceError(
              "INVALID_STATUS_FILTER",
              `'status' must be one of: ${[...validStatuses].join(", ")}.`,
              400
            );
          }

          const result = await intentService.listIntents({
            poolId: String(req.params.poolId),
            status: rawStatus as PoolRebalanceIntentStatus | undefined,
            page,
            limit,
          });

          res.status(200).json({ success: true, data: result });
        } catch (error) {
          next(toPublic(error));
        }
      }
    );

    router.get(
      "/:poolId/rebalances/intents/:intentId",
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const view = await intentService.getIntent(String(req.params.intentId));
          // Confirm the intent belongs to the requested pool.
          if (view.pool_id !== String(req.params.poolId)) {
            throw new ServiceError("INTENT_NOT_FOUND", "Rebalance intent not found.", 404);
          }
          res.status(200).json({ success: true, data: view });
        } catch (error) {
          next(toPublic(error));
        }
      }
    );
  }

  return router;
}
