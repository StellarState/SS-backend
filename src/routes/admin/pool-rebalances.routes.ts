import { Router, type NextFunction, type Request, type Response } from "express";
import type { PoolRebalancePlanService } from "@/services/pool-rebalance-plan.service";
import type { PoolRebalanceIntentService } from "@/services/pool-rebalance-intent.service";
import type { AuthenticatedRequest } from "@/types/auth";
import { ServiceError } from "@/utils/service-error";
import { PublicAppError } from "@/utils/http-error";
import { logger } from "@/observability/logger";

/**
 * Admin pool rebalance review (issue #900). Mounted under /admin/pools, so
 * the admin router's IP whitelist and admin-role gate apply.
 *
 * GET  /:poolId/rebalances/dry-run?total_value=<int>
 *      Read-only report: transfers, limit checks and a snapshot_id.
 * POST /:poolId/rebalances/:rebalanceId/execute
 *      Body { snapshot_id, total_value }. Rejected with 409 REBALANCE_STALE
 *      when the snapshot no longer matches the live proposal.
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

  if (intentService) {
    router.get("/rebalance-intents", async (_req: Request, res: Response, next: NextFunction) => {
      try {
        const outcomes = await intentService.listOutcomes();
        res.status(200).json({ success: true, data: { intents: outcomes } });
      } catch (error) {
        next(toPublic(error));
      }
    });

    router.get(
      "/rebalance-intents/:intentId",
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const outcome = await intentService.getOutcome(String(req.params.intentId));
          if (!outcome) {
            res.status(404).json({
              success: false,
              error: { code: "REBALANCE_INTENT_NOT_FOUND", message: "Rebalance intent not found." },
            });
            return;
          }
          res.status(200).json({ success: true, data: outcome });
        } catch (error) {
          next(toPublic(error));
        }
      }
    );
  }

  return router;
}
