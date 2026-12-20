import { Router, type Response, type NextFunction } from "express";
import type { RequestReplayCaptureService } from "@/services/request-replay-capture.service";
import type { AuthenticatedRequest } from "@/types/auth";
import { PublicAppError } from "@/utils/http-error";
import { ServiceError } from "@/utils/service-error";

function mapError(error: unknown): unknown {
  if (error instanceof ServiceError) {
    return new PublicAppError(error.statusCode, error.message, error.code, error.details);
  }
  return error;
}

function actorFromRequest(req: AuthenticatedRequest) {
  const roleHeader =
    typeof req.headers["x-support-role"] === "string" ? req.headers["x-support-role"] : undefined;
  const role = req.user?.role ?? roleHeader ?? (req.headers["x-admin-key"] ? "admin" : "");
  const id = req.user?.id ?? "admin-api-key";
  const rawScopes =
    typeof req.headers["x-support-scopes"] === "string"
      ? req.headers["x-support-scopes"]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
  return { id, role, scopes: rawScopes };
}

export function createAdminDiagnosticsReplayRouter(
  replayService: RequestReplayCaptureService
): Router {
  const router = Router();

  router.post("/", (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const bundle = replayService.capture({
        actor: actorFromRequest(req),
        correlationId: String(body.correlationId ?? ""),
        authorizationScope: String(body.authorizationScope ?? ""),
        method: String(body.method ?? "GET"),
        path: String(body.path ?? "/"),
        headers:
          body.headers && typeof body.headers === "object"
            ? (body.headers as Record<string, string>)
            : undefined,
        query:
          body.query && typeof body.query === "object"
            ? (body.query as Record<string, unknown>)
            : undefined,
        body: body.body,
        responseStatus: typeof body.responseStatus === "number" ? body.responseStatus : undefined,
        errorCode: typeof body.errorCode === "string" ? body.errorCode : null,
        ttlMs: typeof body.ttlMs === "number" ? body.ttlMs : undefined,
        deleteAfterUse: typeof body.deleteAfterUse === "boolean" ? body.deleteAfterUse : true,
      });

      res.status(201).json({ success: true, data: bundle });
    } catch (error) {
      next(mapError(error));
    }
  });

  router.get("/:bundleId", (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const bundleId = String(req.params.bundleId ?? "").trim();
      const correlationId =
        typeof req.query.correlationId === "string" ? req.query.correlationId : undefined;
      const bundle = replayService.readBundle(bundleId, actorFromRequest(req), correlationId);
      res.status(200).json({ success: true, data: bundle });
    } catch (error) {
      next(mapError(error));
    }
  });

  router.post("/cleanup", (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const batchLimit = typeof req.body?.batchLimit === "number" ? req.body.batchLimit : undefined;
      const summary = replayService.cleanupExpired(batchLimit);
      res.status(200).json({ success: true, data: summary });
    } catch (error) {
      next(mapError(error));
    }
  });

  return router;
}
