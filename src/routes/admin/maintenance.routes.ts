import { Router } from "express";
import type { Request, Response } from "express";
import type { AppLogger } from "@/observability/logger";
import type { MaintenanceModeService } from "@/services/maintenance-mode.service";
import type { AuthenticatedRequest } from "@/types/auth";
import { AppError } from "@/utils/http-error";

const MAX_MAINTENANCE_MESSAGE_LENGTH = 500;

export function createMaintenanceRouter(
  maintenanceMode: MaintenanceModeService,
  appLogger: AppLogger
): Router {
  const router = Router();

  router.get("/", (_req: Request, res: Response) => {
    res.status(200).json({ success: true, data: maintenanceMode.getStatus() });
  });

  router.put("/", (req: AuthenticatedRequest, res: Response, next) => {
    const body: unknown = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      next(new AppError(400, "A JSON object is required.", "INVALID_MAINTENANCE_REQUEST"));
      return;
    }

    const input = body as Record<string, unknown>;
    if (typeof input.enabled !== "boolean") {
      next(new AppError(400, "'enabled' must be a boolean.", "INVALID_MAINTENANCE_REQUEST"));
      return;
    }

    if (
      input.message !== undefined &&
      (typeof input.message !== "string" ||
        input.message.trim().length > MAX_MAINTENANCE_MESSAGE_LENGTH)
    ) {
      next(
        new AppError(
          400,
          `'message' must be a string no longer than ${MAX_MAINTENANCE_MESSAGE_LENGTH} characters.`,
          "INVALID_MAINTENANCE_REQUEST"
        )
      );
      return;
    }

    const previous = maintenanceMode.getStatus();
    const actor = req.user?.id ?? "admin-api-key";
    const message =
      input.enabled && typeof input.message === "string" ? input.message.trim() || null : null;
    const status = maintenanceMode.setEnabled(input.enabled, message, actor);

    appLogger.info("Maintenance mode changed", {
      action: input.enabled ? "enabled" : "disabled",
      actor,
      previous_enabled: previous.enabled,
      enabled: status.enabled,
      message: status.message,
      changed_at: status.changedAt,
    });

    res.status(200).json({ success: true, data: status });
  });

  router.delete("/", (req: AuthenticatedRequest, res: Response) => {
    const previous = maintenanceMode.getStatus();
    const actor = req.user?.id ?? "admin-api-key";
    const status = maintenanceMode.setEnabled(false, null, actor);

    appLogger.info("Maintenance mode changed", {
      action: "disabled",
      actor,
      previous_enabled: previous.enabled,
      enabled: status.enabled,
      message: status.message,
      changed_at: status.changedAt,
    });

    res.status(200).json({ success: true, data: status });
  });

  return router;
}
