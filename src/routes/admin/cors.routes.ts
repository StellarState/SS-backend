import { Router, type Request, type Response, type NextFunction } from "express";
import type { AppLogger } from "@/observability/logger";
import type { CorsOriginService } from "@/services/cors-origin.service";
import type { AuthenticatedRequest } from "@/types/auth";
import { AppError } from "@/utils/http-error";

const MAX_REASON_LENGTH = 500;

function parseOptionalReason(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return null;
  }
  const reason = (body as Record<string, unknown>).reason;
  if (reason === undefined || reason === null) {
    return null;
  }
  if (typeof reason !== "string" || reason.trim().length > MAX_REASON_LENGTH) {
    throw new AppError(
      400,
      `'reason' must be a string no longer than ${MAX_REASON_LENGTH} characters.`,
      "INVALID_CORS_REQUEST"
    );
  }
  return reason.trim() || null;
}

export function createAdminCorsRouter(
  corsOrigins: CorsOriginService,
  appLogger: AppLogger
): Router {
  const router = Router();

  // GET /api/v1/admin/cors — inspect current, staged next, effective origins, and rotation audit
  router.get("/", (_req: Request, res: Response) => {
    res.status(200).json({ success: true, data: corsOrigins.getStatus() });
  });

  // POST /api/v1/admin/cors/validate — dry-run validate candidate origins without mutating state
  router.post("/validate", (req: Request, res: Response, next: NextFunction) => {
    const body: unknown = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      next(
        new AppError(
          400,
          "A JSON object with an 'origins' array is required.",
          "INVALID_CORS_REQUEST"
        )
      );
      return;
    }

    const result = corsOrigins.validate((body as Record<string, unknown>).origins);
    res.status(result.valid ? 200 : 400).json({
      success: result.valid,
      data: result,
      ...(result.valid
        ? {}
        : {
            error: {
              code: "INVALID_CORS_ORIGIN",
              message: "One or more CORS origins failed validation.",
              details: { errors: result.errors },
            },
          }),
    });
  });

  // PUT /api/v1/admin/cors/next — stage next origin set while retaining current origins
  router.put("/next", (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const body: unknown = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new AppError(
          400,
          "A JSON object with an 'origins' array is required.",
          "INVALID_CORS_REQUEST"
        );
      }

      const actor = req.user?.id ?? "admin-api-key";
      const reason = parseOptionalReason(body);
      const { status, audit } = corsOrigins.stageNext(
        (body as Record<string, unknown>).origins,
        actor,
        reason
      );

      appLogger.info("CORS next origins staged", {
        auditId: audit.id,
        action: audit.action,
        actor: audit.actor,
        version: audit.version,
        currentOrigins: audit.currentOrigins,
        nextOrigins: audit.nextOrigins,
        reason: audit.reason,
      });

      res.status(200).json({ success: true, data: { status, audit } });
    } catch (error) {
      next(error);
    }
  });

  // POST /api/v1/admin/cors/promote — promote staged next origins to current
  router.post("/promote", (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.user?.id ?? "admin-api-key";
      const reason = parseOptionalReason(req.body);
      const { status, audit } = corsOrigins.promoteNext(actor, reason);

      appLogger.info("CORS next origins promoted to current", {
        auditId: audit.id,
        action: audit.action,
        actor: audit.actor,
        version: audit.version,
        previousCurrent: audit.previousCurrent,
        currentOrigins: audit.currentOrigins,
        reason: audit.reason,
      });

      res.status(200).json({ success: true, data: { status, audit } });
    } catch (error) {
      next(error);
    }
  });

  // POST /api/v1/admin/cors/rollback — roll back to previous origin snapshot
  router.post("/rollback", (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const actor = req.user?.id ?? "admin-api-key";
      const reason = parseOptionalReason(req.body);
      const { status, audit } = corsOrigins.rollback(actor, reason);

      appLogger.info("CORS origins rolled back", {
        auditId: audit.id,
        action: audit.action,
        actor: audit.actor,
        version: audit.version,
        previousCurrent: audit.previousCurrent,
        currentOrigins: audit.currentOrigins,
        nextOrigins: audit.nextOrigins,
        reason: audit.reason,
      });

      res.status(200).json({ success: true, data: { status, audit } });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
