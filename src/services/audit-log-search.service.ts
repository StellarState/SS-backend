import { createHash } from "crypto";
import type { DataSource } from "typeorm";
import { UserAuditLog, type UserAuditAction } from "../models/UserAuditLog.model";
import { decodeCursor, encodeCursor } from "../utils/cursor-pagination.utils";
import { AppError } from "../utils/http-error";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const AUDIT_SEARCH_DEFAULT_LIMIT = 20;
export const AUDIT_SEARCH_MAX_LIMIT = 100;
export const AUDIT_EXPORT_MAX_ROWS = 1000;

/**
 * Filters callers may supply. Only these fields reach the database; all other
 * query parameters are ignored.
 */
export const ALLOWED_FILTER_FIELDS = ["action", "from", "to"] as const;
export type AllowedFilterField = (typeof ALLOWED_FILTER_FIELDS)[number];

/**
 * Fields included in a normal (non-export) search result. Raw UUIDs are
 * redacted to their first 8 hex characters so operators can correlate records
 * without reconstructing the full identifier.
 */
export const SEARCH_FIELD_ALLOWLIST = [
  "id",
  "targetUserId",
  "actorUserId",
  "action",
  "previousValue",
  "newValue",
  "reason",
  "createdAt",
] as const;

/**
 * Fields present in an export record. Full UUIDs are included but raw IPs and
 * secrets are never stored in the audit log so they cannot appear here.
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

// ---------------------------------------------------------------------------
// UUID redaction
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Replaces the last 28 characters of a UUID with asterisks, leaving only the
 * first 8 hex digits visible for correlation without exposing the full value.
 *
 * Non-UUID strings are returned unchanged.
 */
export function redactUuid(value: string): string {
  if (!UUID_RE.test(value)) return value;
  return `${value.slice(0, 8)}-****-****-****-************`;
}

// ---------------------------------------------------------------------------
// Free-text truncation
// ---------------------------------------------------------------------------

const REASON_MAX_LENGTH = 120;

/**
 * Truncates a free-text reason to `REASON_MAX_LENGTH` characters. If the
 * value is null it is returned as-is; truncated values get a trailing "…".
 */
export function truncateReason(value: string | null): string | null {
  if (value === null) return null;
  if (value.length <= REASON_MAX_LENGTH) return value;
  return `${value.slice(0, REASON_MAX_LENGTH)}…`;
}

// ---------------------------------------------------------------------------
// Record shapes
// ---------------------------------------------------------------------------

/** A search result row — UUIDs are redacted, reasons are truncated. */
export interface AuditLogRecord {
  id: string;
  targetUserId: string;
  actorUserId: string;
  action: UserAuditAction;
  previousValue: string;
  newValue: string;
  reason: string | null;
  createdAt: string; // ISO 8601
}

/** An export row — full identifiers, same fields as search. */
export interface AuditLogExportRecord {
  id: string;
  targetUserId: string;
  actorUserId: string;
  action: UserAuditAction;
  previousValue: string;
  newValue: string;
  reason: string | null;
  createdAt: string; // ISO 8601
}

export interface AuditLogSearchInput {
  action?: UserAuditAction;
  from?: Date;
  to?: Date;
  cursor?: string;
  limit?: number;
}

export interface AuditLogSearchResult {
  items: AuditLogRecord[];
  limit: number;
  nextCursor: string | null;
}

export interface AuditLogExportInput {
  action?: UserAuditAction;
  from?: Date;
  to?: Date;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Every `UserAuditAction` the audit trail can contain. The filter allowlist is
 * derived from this list so a newly written action becomes searchable the
 * moment the model learns about it, while any other value stays rejected.
 */
export const AUDIT_ACTIONS: readonly UserAuditAction[] = [
  "role_updated",
  "suspended",
  "unsuspended",
  "appeal_submitted",
  "appeal_under_review",
  "appeal_approved",
  "appeal_rejected",
  "payout_address_requested",
  "payout_address_approval",
  "payout_address_approved",
  "payout_address_revoked",
  "payout_address_expired",
];

const VALID_ACTIONS = new Set<string>(AUDIT_ACTIONS);

function toRecord(row: UserAuditLog): AuditLogRecord {
  return {
    id: redactUuid(row.id),
    targetUserId: redactUuid(row.targetUserId),
    actorUserId: redactUuid(row.actorUserId),
    action: row.action,
    previousValue: row.previousValue,
    newValue: row.newValue,
    reason: truncateReason(row.reason),
    createdAt: row.createdAt.toISOString(),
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
    reason: row.reason,
    createdAt: row.createdAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class AuditLogSearchService {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * Returns redacted, keyset-paginated audit log records.
   *
   * Only `action`, `from` and `to` are accepted as filters; all other inputs
   * have no effect on the query.
   */
  async search(input: AuditLogSearchInput): Promise<AuditLogSearchResult> {
    const pageSize = Math.min(
      Math.max(input.limit ?? AUDIT_SEARCH_DEFAULT_LIMIT, 1),
      AUDIT_SEARCH_MAX_LIMIT
    );

    if (input.action !== undefined && !VALID_ACTIONS.has(input.action)) {
      throw new AppError(
        400,
        `Invalid action filter. Allowed values: ${[...VALID_ACTIONS].join(", ")}.`,
        "INVALID_FILTER"
      );
    }

    const qb = this.dataSource
      .getRepository(UserAuditLog)
      .createQueryBuilder("log")
      .orderBy("log.createdAt", "DESC")
      .addOrderBy("log.id", "DESC")
      .take(pageSize + 1);

    if (input.action) {
      qb.andWhere("log.action = :action", { action: input.action });
    }
    if (input.from) {
      qb.andWhere("log.createdAt >= :from", { from: input.from });
    }
    if (input.to) {
      qb.andWhere("log.createdAt <= :to", { to: input.to });
    }
    if (input.cursor) {
      let decoded: { createdAt: Date; id: string };
      try {
        decoded = decodeCursor(input.cursor);
      } catch {
        throw new AppError(400, "Invalid pagination cursor.", "INVALID_CURSOR");
      }
      qb.andWhere(
        "(log.createdAt < :createdAt OR (log.createdAt = :createdAt AND log.id < :id))",
        decoded
      );
    }

    const rows = await qb.getMany();
    const page = rows.slice(0, pageSize);
    const last = page[page.length - 1];

    return {
      items: page.map(toRecord),
      limit: pageSize,
      nextCursor: rows.length > pageSize && last ? encodeCursor(last.createdAt, last.id) : null,
    };
  }

  /**
   * Returns up to `AUDIT_EXPORT_MAX_ROWS` rows with full identifiers,
   * ordered oldest-first so the export is deterministic.
   *
   * Callers must have already verified the export token before calling this
   * method.
   */
  async export(input: AuditLogExportInput): Promise<AuditLogExportRecord[]> {
    if (input.action !== undefined && !VALID_ACTIONS.has(input.action)) {
      throw new AppError(
        400,
        `Invalid action filter. Allowed values: ${[...VALID_ACTIONS].join(", ")}.`,
        "INVALID_FILTER"
      );
    }

    const qb = this.dataSource
      .getRepository(UserAuditLog)
      .createQueryBuilder("log")
      .orderBy("log.createdAt", "ASC")
      .addOrderBy("log.id", "ASC")
      .take(AUDIT_EXPORT_MAX_ROWS);

    if (input.action) {
      qb.andWhere("log.action = :action", { action: input.action });
    }
    if (input.from) {
      qb.andWhere("log.createdAt >= :from", { from: input.from });
    }
    if (input.to) {
      qb.andWhere("log.createdAt <= :to", { to: input.to });
    }

    const rows = await qb.getMany();
    return rows.map(toExportRecord);
  }
}

// ---------------------------------------------------------------------------
// Export token verification
// ---------------------------------------------------------------------------

/**
 * Performs a constant-time comparison of the caller-supplied export token
 * against the configured `AUDIT_EXPORT_SECRET`. Returns true only when both
 * values are non-empty and identical.
 *
 * The secret is never logged or included in a response body.
 */
export function verifyExportToken(token: string | undefined, secret: string | undefined): boolean {
  if (!token || !secret) return false;
  // Constant-time comparison via HMAC to prevent timing attacks.
  const expected = createHash("sha256").update(secret).digest();
  const actual = createHash("sha256").update(token).digest();
  if (expected.length !== actual.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected[i] ^ actual[i];
  }
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createAuditLogSearchService(dataSource: DataSource): AuditLogSearchService {
  return new AuditLogSearchService(dataSource);
}
