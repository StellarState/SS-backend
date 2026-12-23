import { Router } from "express";
import { AppError } from "../../utils/http-error";
import type { AuditService } from "../../services/audit.service";

function optionalDate(value: unknown, name: string): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime()))
    throw new AppError(400, `Invalid ${name} date.`, "INVALID_DATE");
  return date;
}

export function createAuditLogsRouter(auditService: AuditService): Router {
  const router = Router();

  router.get("/", async (req, res, next) => {
    try {
      const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new AppError(400, "limit must be between 1 and 100.", "INVALID_LIMIT");
      }
      const result = await auditService.list({
        actor: typeof req.query.actor === "string" ? req.query.actor : undefined,
        action: typeof req.query.action === "string" ? req.query.action : undefined,
        resource: typeof req.query.resource === "string" ? req.query.resource : undefined,
        from: optionalDate(req.query.from, "from"),
        to: optionalDate(req.query.to, "to"),
        cursor: typeof req.query.cursor === "string" ? req.query.cursor : undefined,
        limit,
      });
      res.json({
        success: true,
        data: result.items,
        meta: { limit, nextCursor: result.nextCursor },
      });
    } catch (error) {
      if (error instanceof AppError) return next(error);
      next(error);
    }
  });

  router.get("/verify", async (_req, res, next) => {
    try {
      const result = await auditService.verify();
      res.status(result.valid ? 200 : 409).json({ success: result.valid, data: result });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
