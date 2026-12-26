import { Router, type Request, type Response, type NextFunction } from "express";
import { AppError } from "@/utils/http-error";
import {
  AUDIT_SEARCH_MAX_LIMIT,
  EXPORT_FIELD_ALLOWLIST,
  SEARCH_FIELD_ALLOWLIST,
  verifyExportToken,
  type AuditLogSearchInput,
  type AuditLogExportInput,
} from "@/services/audit-log-search.service";
import type { AuditLogSearchService } from "@/services/audit-log-search.service";
import type { UserAuditAction } from "@/models/UserAuditLog.model";

// ---------------------------------------------------------------------------
// Query parsers
// ---------------------------------------------------------------------------

function parseIsoDate(raw: unknown, field: string): Date | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const parsed = new Date(String(raw));
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError(400, `Invalid '${field}' date. Use ISO 8601.`, "INVALID_DATE");
  }
  return parsed;
}

function parseLimit(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > AUDIT_SEARCH_MAX_LIMIT) {
    throw new AppError(
      400,
      `limit must be an integer between 1 and ${AUDIT_SEARCH_MAX_LIMIT}.`,
      "INVALID_LIMIT"
    );
  }
  return n;
}

function parseSearchQuery(query: Request["query"]): AuditLogSearchInput {
  return {
    action: query.action ? (String(query.action) as UserAuditAction) : undefined,
    from: parseIsoDate(query.from, "from"),
    to: parseIsoDate(query.to, "to"),
    cursor: query.cursor ? String(query.cursor) : undefined,
    limit: parseLimit(query.limit),
  };
}

function parseExportQuery(query: Request["query"]): AuditLogExportInput {
  return {
    action: query.action ? (String(query.action) as UserAuditAction) : undefined,
    from: parseIsoDate(query.from, "from"),
    to: parseIsoDate(query.to, "to"),
  };
}

// ---------------------------------------------------------------------------
// Router factory
// ---------------------------------------------------------------------------

export function createAuditLogsRouter(auditLogSearchService: AuditLogSearchService): Router {
  const router = Router();

  /**
   * GET /admin/audit-logs
   *
   * Paginated, privacy-preserving search over audit events. Accepts only these
   * query parameters; every other parameter is ignored:
   *   - action  (string, optional) — one of the values in AUDIT_ACTIONS
   *     (role_updated, suspended, unsuspended, appeal_*, payout_address_*)
   *   - from    (ISO 8601, optional) — inclusive lower bound on createdAt
   *   - to      (ISO 8601, optional) — inclusive upper bound on createdAt
   *   - cursor  (string, optional)   — opaque pagination cursor from a previous response
   *   - limit   (integer, optional)  — page size, 1–100, default 20
   *
   * Records are normalized to the SEARCH_FIELD_ALLOWLIST: UUIDs are redacted
   * to their first 8 hex characters and free-text reasons are truncated, so
   * neither wallet nor document identifiers nor raw IPs are ever returned.
   * The allowlist itself is echoed in `meta.fieldAllowlist` on every response.
   */
  router.get("/", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseSearchQuery(req.query);
      const result = await auditLogSearchService.search(input);
      res.status(200).json({
        success: true,
        data: result.items,
        meta: {
          limit: result.limit,
          hasNextPage: result.nextCursor !== null,
          nextCursor: result.nextCursor,
          fieldAllowlist: [...SEARCH_FIELD_ALLOWLIST],
        },
      });
    } catch (error) {
      next(error);
    }
  });

  /**
   * GET /admin/audit-logs/export
   *
   * Exports up to AUDIT_EXPORT_MAX_ROWS audit log rows with full identifiers.
   * Requires the caller to supply a valid `x-export-token` header whose value
   * matches the `AUDIT_EXPORT_SECRET` environment variable, compared in
   * constant time. This gate is intentionally separate from the ordinary
   * admin JWT so that read-only audit search and privileged bulk export
   * require distinct credentials.
   *
   * Accepts the same `action`, `from` and `to` filters as the search endpoint.
   * The response body documents the `EXPORT_FIELD_ALLOWLIST` so consumers know
   * exactly which fields may be present.
   */
  router.get("/export", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const token = req.headers["x-export-token"];
      const secret = process.env.AUDIT_EXPORT_SECRET;

      if (!verifyExportToken(typeof token === "string" ? token : undefined, secret)) {
        throw new AppError(
          403,
          "A valid x-export-token header is required for audit log export.",
          "EXPORT_FORBIDDEN"
        );
      }

      const input = parseExportQuery(req.query);
      const rows = await auditLogSearchService.export(input);

      res.status(200).json({
        success: true,
        data: rows,
        meta: {
          count: rows.length,
          fieldAllowlist: [...EXPORT_FIELD_ALLOWLIST],
        },
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
