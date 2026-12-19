import { Router, type Response, type NextFunction } from "express";
import { createAuthMiddleware } from "../middleware/auth.middleware";
import type { AuthService } from "../services/auth.service";
import type { DownloadCapabilityService } from "../services/download-capability.service";
import type { AuthenticatedRequest } from "../types/auth";
import { HttpError, PublicAppError } from "../utils/http-error";
import { ServiceError } from "../utils/service-error";

export interface DownloadsRouterDependencies {
  authService: AuthService;
  downloadCapabilityService: DownloadCapabilityService;
}

export function createDownloadsRouter({
  authService,
  downloadCapabilityService,
}: DownloadsRouterDependencies): Router {
  const router = Router();
  const auth = createAuthMiddleware(authService);

  router.get(
    "/redeem",
    auth,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        if (!req.user) throw new HttpError(401, "Authentication required");
        const token = typeof req.query.token === "string" ? req.query.token : "";
        const file = await downloadCapabilityService.consume(token, req.user.id);

        res.setHeader("Cache-Control", "no-store, private");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${safeFilename(file.filename)}"`
        );
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("X-Download-Job-Id", file.jobId);
        res.type(file.contentType).status(200).send(file.body);
      } catch (error) {
        next(mapServiceError(error));
      }
    }
  );

  router.delete(
    "/:jobId",
    auth,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        if (!req.user) throw new HttpError(401, "Authentication required");
        const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId;
        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(jobId)
        ) {
          throw new HttpError(400, "Invalid download job id");
        }

        const result = await downloadCapabilityService.revoke(jobId, req.user.id);
        res.status(200).json({ success: true, data: result });
      } catch (error) {
        next(mapServiceError(error));
      }
    }
  );

  return router;
}

function safeFilename(filename: string): string {
  return filename.replace(/["\\\r\n]/g, "_");
}

function mapServiceError(error: unknown): unknown {
  if (error instanceof ServiceError) {
    return new PublicAppError(error.statusCode, error.message, error.code, error.details);
  }
  return error;
}
