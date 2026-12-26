import { Router } from "express";
import type { Request, Response, NextFunction } from "express";

import { AppError, PublicAppError } from "@/utils/http-error";
import {
  AUDIT_SEARCH_MAX_LIMIT,
  EXPORT_MAX_ROWS,
  SEARCHABLE_ACTIONS,
  type AuditLogSearchService,
  type UserAuditAction,
} from "@/services/audit-log-search.service";

// ---------------------------------------------------------------------------
// Query parsers
// ---------------------------------------------------------------------------

function parseAction(raw: unknown): UserAuditAction | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = String(raw);
  if (!SEARCHABLE_ACTIONS.includes(value as UserAuditAction)) {
    throw new PublicAppError(
      400,
      `action must be one of: ${SEARCHABLE_ACTIONS.join(", ")}`,
      "INVALID_ACTION",
      { allowedActions: [...SEARCHABLE_ACTIONS] }
    );
  }
  return value as UserAuditAction;
}

function parseDate(raw: unknown, field: string): Date | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const parsed = new Date(String(raw));
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError(400, `Invalid '${field}' date. Use ISO 8601.`, "INVALID_DATE");
  }
  return parsed;
}

function parseLimit(raw: unknown, max: number): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new AppError(400, `limit must be an integer between 1 and ${max}.`, "INVALID_LIMIT");
  }
  return value;
}

// ---------------------------------------------------------------------------
// Router factory
// ---------------------------------------------------------------------------

export interface AuditLogSearchRouterDependencies {
  auditLogSearchService: AuditLogSearchService;
}

/**
 * Mounts two admin-only audit log endpoints:
 *
 *   GET  /admin/audit-logs          — paginated search (redacted identifiers)
 *   GET  /admin/audit-logs/export   — bulk export (full identifiers, separate auth gate)
 *
 * Both endpoints:
 *   - Accept only the allowlisted filter fields (action, from, to).
 *   - Never surface raw IPs; identifiers in search results are redacted.
 *   - Use stable keyset pagination semantics so cursors survive concurrent inserts.
 *
 * The router itself does not attach authentication middleware; the parent admin
 * router already enforces IP whitelist + admin-role checks before any sub-router
 * runs. The export endpoint adds an extra `x-export-token` header check on top
 * of that so export authorization is separately auditable from ordinary search.
 */
export function createAuditLogSearchRouter({
  auditLogSearchService,
}: AuditLogSearchRouterDependencies): Router {
  const router = Router();

  // ---- GET /admin/audit-logs ---- Paginated, redacted search ----
  router.get("/", async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const action = parseAction(req.query.action);
      const from = parseDate(req.query.from, "from");
      const to = parseDate(req.query.to, "to");
      const limit = parseLimit(req.query.limit, AUDIT_SEARCH_MAX_LIMIT);
      const cursor =
        req.query.cursor !== undefined ? String(req.query.cursor) : undefined;

      if (from && to && from >= to) {
        throw new AppError(400, "'from' must be earlier than 'to'.", "INVALID_DATE_RANGE");
      }

      const result = await auditLogSearchService.search({
        action,
        from,
        to,
        cursor,
        limit,
      });

      res.status(200).json({
        success: true,
        data: result.items,
        meta: {
          limit: result.limit,
          hasNextPage: result.nextCursor !== null,
          nextCursor: result.nextCursor,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  // ---- GET /admin/audit-logs/export ---- Bulk export with extra auth gate ----
  //
  // Export authorization is separate from ordinary search:
  //   - Callers must present `x-export-token` matching AUDIT_EXPORT_SECRET.
  //   - Results include full (un-redacted) identifiers.
  //   - The field allowlist is documented in AuditLogExportRecord / EXPORT_FIELD_ALLOWLIST.
  router.get(
    "/export",
    (req: Request, _res: Response, next: NextFunction): void => {
      const exportSecret = process.env.AUDIT_EXPORT_SECRET;
      if (!exportSecret) {
        // No export secret configured — disable the endpoint entirely.
        next(
          new AppError(
            403,
            "Audit log export is not enabled on this deployment.",
            "EXPORT_DISABLED"
          )
        );
        return;
      }
      const provided = req.headers["x-export-token"];
      if (!provided || provided !== exportSecret) {
        next(new AppError(403, "Export authorization required.", "EXPORT_FORBIDDEN"));
        return;
      }
      next();
    },
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const action = parseAction(req.query.action);
        const from = parseDate(req.query.from, "from");
        const to = parseDate(req.query.to, "to");
        const limit = parseLimit(req.query.limit, EXPORT_MAX_ROWS);

        if (from && to && from >= to) {
          throw new AppError(400, "'from' must be earlier than 'to'.", "INVALID_DATE_RANGE");
        }

        const result = await auditLogSearchService.export({
          action,
          from,
          to,
          limit,
        });

        res.status(200).json({
          success: true,
          data: result.items,
          meta: {
            total: result.total,
            truncated: result.truncated,
            fields: result.fields,
          },
        });
      } catch (error) {
        next(error);
      }
    }
  );

  return router;
}
