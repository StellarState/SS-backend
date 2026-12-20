import { Router } from "express";
import type { Response } from "express";
import type { AuthenticatedRequest } from "@/types/auth";
import type { EventIndexerService } from "@/services/stellar/event-indexer.service";
import { AppError } from "@/utils/http-error";

const MAX_PAUSE_REASON_LENGTH = 500;

export function createIndexerControlRouter(eventIndexer: EventIndexerService): Router {
  const router = Router();

  router.get("/", async (_req: AuthenticatedRequest, res: Response, next) => {
    try {
      const paused = await eventIndexer.isPaused();
      res.status(200).json({ success: true, data: { paused } });
    } catch (err) {
      next(err);
    }
  });

  router.post("/pause", async (req: AuthenticatedRequest, res: Response, next) => {
    try {
      const body: unknown = req.body ?? {};
      const input = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};

      if (
        input.reason !== undefined &&
        (typeof input.reason !== "string" ||
          input.reason.trim().length > MAX_PAUSE_REASON_LENGTH)
      ) {
        next(
          new AppError(
            400,
            `'reason' must be a string no longer than ${MAX_PAUSE_REASON_LENGTH} characters.`,
            "INVALID_INDEXER_CONTROL_REQUEST"
          )
        );
        return;
      }

      const actorId = req.user?.id ?? "admin-api-key";
      const reason = typeof input.reason === "string" ? input.reason.trim() || null : null;
      await eventIndexer.pause(actorId, reason);
      const paused = await eventIndexer.isPaused();
      res.status(200).json({ success: true, data: { paused } });
    } catch (err) {
      next(err);
    }
  });

  router.post("/resume", async (req: AuthenticatedRequest, res: Response, next) => {
    try {
      const actorId = req.user?.id ?? "admin-api-key";
      await eventIndexer.resume(actorId, null);
      const paused = await eventIndexer.isPaused();
      res.status(200).json({ success: true, data: { paused } });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
