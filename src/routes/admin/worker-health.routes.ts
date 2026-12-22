import { Router } from "express";
import type { Request, Response, NextFunction } from "express";
import type { WorkerHealthRegistry } from "@/observability/worker-health";
import type { HorizonCursorHealthGuard } from "@/services/stellar/horizon-cursor-health.service";
import type { AuthenticatedRequest } from "@/types/auth";

export function createWorkerHealthRouter(
  workerHealthRegistry: WorkerHealthRegistry,
  horizonCursorHealth?: HorizonCursorHealthGuard
): Router {
  const router = Router();

  router.get("/", async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const workers = workerHealthRegistry.getSnapshot();
      const horizonCursors = horizonCursorHealth
        ? await horizonCursorHealth.getAllDiagnostics()
        : undefined;
      const cursorsHealthy =
        !horizonCursors || horizonCursors.every((cursor) => cursor.status !== "quarantined");
      const healthy = workers.every((worker) => worker.state !== "error") && cursorsHealthy;

      res.status(healthy ? 200 : 503).json({
        success: healthy,
        data: {
          workers,
          ...(horizonCursors !== undefined ? { horizonCursors } : {}),
        },
      });
    } catch (error) {
      next(error);
    }
  });

  if (horizonCursorHealth) {
    router.get("/horizon-cursors", async (_req: Request, res: Response, next: NextFunction) => {
      try {
        const cursors = await horizonCursorHealth.getAllDiagnostics();
        const healthy = cursors.every((cursor) => cursor.status !== "quarantined");
        res.status(healthy ? 200 : 503).json({
          success: healthy,
          data: { cursors },
        });
      } catch (error) {
        next(error);
      }
    });

    router.post(
      "/horizon-cursors/:streamKey/release",
      async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
        try {
          const streamKey = String(req.params.streamKey ?? "").trim();
          const actor = req.user?.id ?? "admin-api-key";
          const checkpoint = await horizonCursorHealth.releaseQuarantine(streamKey, actor);
          res.status(200).json({ success: true, data: { checkpoint } });
        } catch (error) {
          next(error);
        }
      }
    );
  }

  return router;
}
