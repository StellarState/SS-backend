import type { NextFunction, Request, Response } from "express";
import type { MaintenanceModeService } from "../services/maintenance-mode.service";
import { PublicAppError } from "../utils/http-error";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
// These GET handlers create or consume persisted download grants.
const MUTATING_GET_PATHS = [
  /^\/(?:api\/v1\/)?invoices\/[^/]+\/document\/?$/i,
  /^\/api\/v1\/downloads\/redeem\/?$/i,
];
const MAINTENANCE_CONTROL_PATHS = new Set([
  "/api/v1/admin/maintenance",
  "/api/v1/admin/maintenance/",
]);

export function createMaintenanceModeMiddleware(maintenanceMode: MaintenanceModeService) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const isMutation =
      MUTATING_METHODS.has(req.method) ||
      (req.method === "GET" && MUTATING_GET_PATHS.some((path) => path.test(req.path)));
    if (
      !maintenanceMode.isEnabled() ||
      !isMutation ||
      MAINTENANCE_CONTROL_PATHS.has(req.path.toLowerCase())
    ) {
      next();
      return;
    }

    const status = maintenanceMode.getStatus();
    next(
      new PublicAppError(
        503,
        status.message ?? "The service is temporarily unavailable for maintenance.",
        "MAINTENANCE_MODE",
        {
          maintenance: {
            enabled: status.enabled,
            message: status.message,
          },
        }
      )
    );
  };
}
