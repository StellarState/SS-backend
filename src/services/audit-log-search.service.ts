import type { DataSource } from "typeorm";
import { UserAuditLog, type UserAuditAction } from "../models/UserAuditLog.model";
export type { UserAuditAction };
import { AppError } from "../utils/http-error";
import { encodeCursor, decodeCursor } from "../utils/cursor-pagination.utils";

// ---------------------------------------------------------------------------
// Allowlisted filter fields — only these may appear in a search query.
// ---------------------------------------------------------------------------

/** Actions operators may filter on. */
export const SEARCHABLE_ACTIONS: readonly UserAuditAction[] = [
  "role_updated",
  "suspended",
  "unsuspended",
];

export const AUDIT_SEARCH_DEFAULT_LIMIT = 20;
export const AUDIT_SEARCH_MAX_LIMIT = 100;

// ---------------------------------------------------------------------------
// Redaction helpers
// ---------------------------------------------------------------------------

/**
 * Mask all but the first and last 4 characters of a UUID so callers cannot
 * enumerate wallet or document identifiers from audit results.
 *
 * "550e8400-e29b-41d4-a716-446655440000"
 *   => "550e****-****-****-****-********0000"
 */
export function redactUuid(id: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return "****";
  }
  const clean = id.replace(/-/g, "");
  const prefix = clean.slice(0, 4);
  const suffix = clean.slice(-4);
  const middle = "*".repeat(clean.length - 8);
  const masked = prefix + middle + suffix;
  return `${masked.slice(0, 8)}-${masked.slice(8, 12)}-${masked.slice(12, 16)}-${masked.slice(16, 20)}-${masked.slice(20)}`;
}

/**
 * Truncate free-text fields (e.g. `reason`) to avoid leaking sensitive
 * content that may have been recorded verbatim by an operator.
 */
const REASON_MAX_LENGTH = 120;
export function truncateReason(value: string | null): string | null {
  if (!value) return null;
  if (value.length <= REASON_MAX_LENGTH) return value;
  return value.slice(0, REASON_MAX_LENGTH) + "…";
}

// ---------------------------------------------------------------------------
// Normalized audit record — the shape returned by search and export.
// ---------------------------------------------------------------------------

/**
 * Fields included in search results. Wallet/document identifiers are redacted;
 * free-text fields are truncated.
 */
export interface AuditLogRecord {
  /** Opaque row id — safe to expose as a stable cursor anchor. */
  id: string;
  /** Redacted target user id. */
  targetUserId: string;
  /** Redacted actor user id. */
  actorUserId: string;
  action: UserAuditAction;
  previousValue: string;
  newValue: string;
  /** Truncated to {@link REASON_MAX_LENGTH} characters. */
  reason: string | null;
  createdAt: Date;
}

/**
 * Additional fields released only in authorized exports. Extends the search
 * record with the full (un-redacted) ids to support reconciliation workflows.
 *
 * The allowlist is documented here rather than scattered across callers so a
 * single source of truth drives both runtime serialization and documentation.
 */
export const EXPORT_FIELD_ALLOWLIST = [
  "id",
  "targetUserId",
  "actorUserId",
  "action",
  "previousValue",
  "newValue",
  "reason",
  "createdAt",
] as const;

export type ExportField = (typeof EXPORT_FIELD_ALLOWLIST)[number];

export interface AuditLogExportRecord extends Record<ExportField, unknown> {
  id: string;
  /** Full target user id — only in authorized exports. */
  targetUserId: string;
  /** Full actor user id — only in authorized exports. */
  actorUserId: string;
  action: UserAuditAction;
  previousValue: string;
  newValue: string;
  reason: string | null;
  createdAt: Date;
}

// ---------------------------------------------------------------------------
// Search input / output
// ---------------------------------------------------------------------------

export interface AuditLogSearchParams {
  /** Filter to a specific action. Must be a member of {@link SEARCHABLE_ACTIONS}. */
  action?: UserAuditAction;
  /** Filter to events on or after this timestamp (ISO 8601). */
  from?: Date;
  /** Filter to events strictly before this timestamp (ISO 8601). */
  to?: Date;
  /** Keyset cursor returned by a previous page. */
  cursor?: string;
  limit?: number;
}

export interface AuditLogSearchResult {
  items: AuditLogRecord[];
  limit: number;
  nextCursor: string | null;
}

export interface AuditLogExportParams {
  action?: UserAuditAction;
  from?: Date;
  to?: Date;
  /** Maximum rows to include in an export. Hard-capped at {@link EXPORT_MAX_ROWS}. */
  limit?: number;
}

export const EXPORT_MAX_ROWS = 1_000;

export interface AuditLogExportResult {
  items: AuditLogExportRecord[];
  fields: readonly ExportField[];
  total: number;
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

function normalizeRecord(row: UserAuditLog): AuditLogRecord {
  return {
    id: row.id,
    targetUserId: redactUuid(row.targetUserId),
    actorUserId: redactUuid(row.actorUserId),
    action: row.action,
    previousValue: row.previousValue,
    newValue: row.newValue,
    reason: truncateReason(row.reason),
    createdAt: row.createdAt,
  };
}

function toExportRecord(row: UserAuditLog): AuditLogExportRecord {
  return {
    id: row.id,
    targetUserId: row.targetUserId,
    actorUserId: row.actorUserId,
    action: row.action,
    previousValue: row.previousValue,
    newValue: row.newValue,
    reason: truncateReason(row.reason),
    createdAt: row.createdAt,
  };
}

export class AuditLogSearchService {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * Search audit events using allowlisted filters. Identifiers in results are
   * redacted; free-text fields are truncated. The query never surfaces raw IPs
   * or wallet addresses.
   */
  async search(params: AuditLogSearchParams): Promise<AuditLogSearchResult> {
    const { action, from, to, cursor, limit } = params;

    if (action !== undefined && !SEARCHABLE_ACTIONS.includes(action)) {
      throw new AppError(
        400,
        `action must be one of: ${SEARCHABLE_ACTIONS.join(", ")}`,
        "INVALID_ACTION",
        { allowedActions: SEARCHABLE_ACTIONS }
      );
    }

    const pageSize = Math.min(
      Math.max(limit ?? AUDIT_SEARCH_DEFAULT_LIMIT, 1),
      AUDIT_SEARCH_MAX_LIMIT
    );

    const query = this.dataSource
      .getRepository(UserAuditLog)
      .createQueryBuilder("log")
      .orderBy("log.createdAt", "DESC")
      .addOrderBy("log.id", "DESC")
      .take(pageSize + 1);

    if (action) {
      query.andWhere("log.action = :action", { action });
    }
    if (from) {
      query.andWhere("log.createdAt >= :from", { from });
    }
    if (to) {
      query.andWhere("log.createdAt < :to", { to });
    }
    if (cursor) {
      let decoded: { createdAt: Date; id: string };
      try {
        decoded = decodeCursor(cursor);
      } catch {
        throw new AppError(400, "Invalid pagination cursor.", "INVALID_CURSOR");
      }
      query.andWhere(
        "(log.createdAt < :createdAt OR (log.createdAt = :createdAt AND log.id < :id))",
        decoded
      );
    }

    const rows = await query.getMany();
    const page = rows.slice(0, pageSize);
    const last = page[page.length - 1];

    return {
      items: page.map(normalizeRecord),
      limit: pageSize,
      nextCursor:
        rows.length > pageSize && last ? encodeCursor(last.createdAt, last.id) : null,
    };
  }

  /**
   * Export audit events for authorized operators. Unlike search, results
   * include full (un-redacted) identifiers so they can be used for
   * reconciliation. The field set is documented in {@link EXPORT_FIELD_ALLOWLIST}.
   *
   * Export authorization is the caller's responsibility (the route layer gates
   * this behind a separate permission check).
   */
  async export(params: AuditLogExportParams): Promise<AuditLogExportResult> {
    const { action, from, to, limit } = params;

    if (action !== undefined && !SEARCHABLE_ACTIONS.includes(action)) {
      throw new AppError(
        400,
        `action must be one of: ${SEARCHABLE_ACTIONS.join(", ")}`,
        "INVALID_ACTION",
        { allowedActions: SEARCHABLE_ACTIONS }
      );
    }

    const cap = Math.min(limit ?? EXPORT_MAX_ROWS, EXPORT_MAX_ROWS);

    const query = this.dataSource
      .getRepository(UserAuditLog)
      .createQueryBuilder("log")
      .orderBy("log.createdAt", "DESC")
      .addOrderBy("log.id", "DESC")
      // Fetch one extra row to detect truncation without a separate COUNT query.
      .take(cap + 1);

    if (action) {
      query.andWhere("log.action = :action", { action });
    }
    if (from) {
      query.andWhere("log.createdAt >= :from", { from });
    }
    if (to) {
      query.andWhere("log.createdAt < :to", { to });
    }

    const rows = await query.getMany();
    const truncated = rows.length > cap;
    const items = rows.slice(0, cap).map(toExportRecord);

    return {
      items,
      fields: EXPORT_FIELD_ALLOWLIST,
      total: items.length,
      truncated,
    };
  }
}

export function createAuditLogSearchService(dataSource: DataSource): AuditLogSearchService {
  return new AuditLogSearchService(dataSource);
}
