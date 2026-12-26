/**
 * Unit tests for AuditLogSearchService, verifyExportToken, redactUuid, and
 * truncateReason (issue #909 — privacy-preserving audit log search).
 */
import {
  AuditLogSearchService,
  AUDIT_ACTIONS,
  AUDIT_SEARCH_DEFAULT_LIMIT,
  AUDIT_SEARCH_MAX_LIMIT,
  AUDIT_EXPORT_MAX_ROWS,
  SEARCH_FIELD_ALLOWLIST,
  EXPORT_FIELD_ALLOWLIST,
  redactUuid,
  truncateReason,
  verifyExportToken,
} from "../src/services/audit-log-search.service";
import type { UserAuditLog } from "../src/models/UserAuditLog.model";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRow(overrides: Partial<UserAuditLog> = {}): UserAuditLog {
  return {
    id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    targetUserId: "11111111-2222-3333-4444-555555555555",
    actorUserId: "66666666-7777-8888-9999-aaaaaaaaaaaa",
    action: "role_updated",
    previousValue: "user",
    newValue: "admin",
    reason: "Promoted to admin",
    createdAt: new Date("2024-01-15T10:00:00.000Z"),
    ...overrides,
  } as UserAuditLog;
}

// ---------------------------------------------------------------------------
// redactUuid
// ---------------------------------------------------------------------------

describe("redactUuid", () => {
  it("redacts the last 28 chars of a valid UUID", () => {
    const result = redactUuid("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(result).toBe("aaaaaaaa-****-****-****-************");
  });

  it("preserves the first 8 hex characters", () => {
    const result = redactUuid("12345678-0000-0000-0000-000000000000");
    expect(result.startsWith("12345678-")).toBe(true);
  });

  it("returns non-UUID strings unchanged", () => {
    expect(redactUuid("role_updated")).toBe("role_updated");
    expect(redactUuid("")).toBe("");
    expect(redactUuid("not-a-uuid")).toBe("not-a-uuid");
  });

  it("handles uppercase UUIDs", () => {
    const result = redactUuid("AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE");
    expect(result).toBe("AAAAAAAA-****-****-****-************");
  });
});

// ---------------------------------------------------------------------------
// truncateReason
// ---------------------------------------------------------------------------

describe("truncateReason", () => {
  it("returns null unchanged", () => {
    expect(truncateReason(null)).toBeNull();
  });

  it("returns short strings unchanged", () => {
    expect(truncateReason("short")).toBe("short");
  });

  it("returns strings of exactly 120 chars unchanged", () => {
    const s = "a".repeat(120);
    expect(truncateReason(s)).toBe(s);
  });

  it("truncates strings longer than 120 chars with an ellipsis", () => {
    const s = "a".repeat(200);
    const result = truncateReason(s);
    expect(result).toHaveLength(121); // 120 + "…"
    expect(result!.endsWith("…")).toBe(true);
  });

  it("preserves exactly 120 leading characters when truncating", () => {
    const s = "b".repeat(150);
    const result = truncateReason(s);
    expect(result!.slice(0, 120)).toBe("b".repeat(120));
  });
});

// ---------------------------------------------------------------------------
// verifyExportToken
// ---------------------------------------------------------------------------

describe("verifyExportToken", () => {
  it("returns true for matching token and secret", () => {
    expect(verifyExportToken("my-secret", "my-secret")).toBe(true);
  });

  it("returns false for mismatched token", () => {
    expect(verifyExportToken("wrong", "my-secret")).toBe(false);
  });

  it("returns false when token is undefined", () => {
    expect(verifyExportToken(undefined, "my-secret")).toBe(false);
  });

  it("returns false when secret is undefined", () => {
    expect(verifyExportToken("token", undefined)).toBe(false);
  });

  it("returns false when both are undefined", () => {
    expect(verifyExportToken(undefined, undefined)).toBe(false);
  });

  it("returns false for empty string token", () => {
    expect(verifyExportToken("", "my-secret")).toBe(false);
  });

  it("returns false for empty string secret", () => {
    expect(verifyExportToken("my-secret", "")).toBe(false);
  });

  it("is case-sensitive", () => {
    expect(verifyExportToken("My-Secret", "my-secret")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Filter allowlist
// ---------------------------------------------------------------------------

describe("AUDIT_ACTIONS filter allowlist", () => {
  it("covers every action the audit trail can record", () => {
    expect([...AUDIT_ACTIONS]).toEqual([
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
    ]);
  });

  it("accepts appeal and payout address actions as filters", async () => {
    const ds = buildMockDataSource([]) as any;
    const svc = new AuditLogSearchService(ds);

    await svc.search({ action: "appeal_approved" });
    await svc.export({ action: "payout_address_revoked" });

    expect(ds._qb.andWhere).toHaveBeenCalledWith(
      expect.stringContaining("action"),
      expect.objectContaining({ action: "appeal_approved" })
    );
    expect(ds._qb.andWhere).toHaveBeenCalledWith(
      expect.stringContaining("action"),
      expect.objectContaining({ action: "payout_address_revoked" })
    );
  });
});

// ---------------------------------------------------------------------------
// Field allowlists
// ---------------------------------------------------------------------------

describe("field allowlists", () => {
  it("search and export allowlists never include identifiers beyond UUIDs or any secret-ish field", () => {
    for (const field of [...SEARCH_FIELD_ALLOWLIST, ...EXPORT_FIELD_ALLOWLIST]) {
      expect([
        "password",
        "secret",
        "token",
        "ip",
        "ipAddress",
        "wallet",
        "documentId",
      ]).not.toContain(field);
    }
  });
});

// ---------------------------------------------------------------------------
// AuditLogSearchService — search
// ---------------------------------------------------------------------------

function buildMockDataSource(rows: UserAuditLog[]) {
  const take = jest.fn().mockReturnThis();
  const andWhere = jest.fn().mockReturnThis();
  const orderBy = jest.fn().mockReturnThis();
  const addOrderBy = jest.fn().mockReturnThis();
  const getMany = jest.fn().mockResolvedValue(rows);

  const qb = { take, andWhere, orderBy, addOrderBy, getMany };

  return {
    getRepository: jest.fn().mockReturnValue({
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    }),
    _qb: qb,
  };
}

describe("AuditLogSearchService.search", () => {
  it("returns redacted items and no next cursor when results fit one page", async () => {
    const rows = [makeRow()];
    const ds = buildMockDataSource(rows) as any;
    const svc = new AuditLogSearchService(ds);

    const result = await svc.search({});

    expect(result.items).toHaveLength(1);
    expect(result.nextCursor).toBeNull();
    // UUIDs must be redacted
    expect(result.items[0].id).toBe("aaaaaaaa-****-****-****-************");
    expect(result.items[0].targetUserId).toBe("11111111-****-****-****-************");
    expect(result.items[0].actorUserId).toBe("66666666-****-****-****-************");
  });

  it("sets hasNextPage and returns a cursor when more rows exist", async () => {
    // Return pageSize + 1 rows so the service knows there is a next page.
    const rows = Array.from({ length: AUDIT_SEARCH_DEFAULT_LIMIT + 1 }, (_, i) =>
      makeRow({
        id: `aaaa000${i}-bbbb-cccc-dddd-eeeeeeeeeeee`,
        createdAt: new Date(`2024-01-${String(i + 1).padStart(2, "0")}T10:00:00.000Z`),
      })
    );
    const ds = buildMockDataSource(rows) as any;
    const svc = new AuditLogSearchService(ds);

    const result = await svc.search({ limit: AUDIT_SEARCH_DEFAULT_LIMIT });

    expect(result.items).toHaveLength(AUDIT_SEARCH_DEFAULT_LIMIT);
    expect(result.nextCursor).not.toBeNull();
  });

  it("caps limit at AUDIT_SEARCH_MAX_LIMIT", async () => {
    const ds = buildMockDataSource([]) as any;
    const svc = new AuditLogSearchService(ds);

    await svc.search({ limit: 9999 });

    // take() is called with max+1 for look-ahead
    expect(ds._qb.take).toHaveBeenCalledWith(AUDIT_SEARCH_MAX_LIMIT + 1);
  });

  it("throws INVALID_FILTER for an unknown action", async () => {
    const ds = buildMockDataSource([]) as any;
    const svc = new AuditLogSearchService(ds);

    await expect(svc.search({ action: "hacked" as any })).rejects.toMatchObject({
      code: "INVALID_FILTER",
    });
  });

  it("throws INVALID_CURSOR for a malformed cursor", async () => {
    const ds = buildMockDataSource([]) as any;
    const svc = new AuditLogSearchService(ds);

    await expect(svc.search({ cursor: "!!bad!!" })).rejects.toMatchObject({
      code: "INVALID_CURSOR",
    });
  });

  it("applies action filter via andWhere", async () => {
    const ds = buildMockDataSource([]) as any;
    const svc = new AuditLogSearchService(ds);

    await svc.search({ action: "suspended" });

    expect(ds._qb.andWhere).toHaveBeenCalledWith(
      expect.stringContaining("action"),
      expect.objectContaining({ action: "suspended" })
    );
  });

  it("applies from filter via andWhere", async () => {
    const ds = buildMockDataSource([]) as any;
    const svc = new AuditLogSearchService(ds);
    const from = new Date("2024-01-01T00:00:00Z");

    await svc.search({ from });

    expect(ds._qb.andWhere).toHaveBeenCalledWith(
      expect.stringContaining("from"),
      expect.objectContaining({ from })
    );
  });

  it("applies to filter via andWhere", async () => {
    const ds = buildMockDataSource([]) as any;
    const svc = new AuditLogSearchService(ds);
    const to = new Date("2024-12-31T23:59:59Z");

    await svc.search({ to });

    expect(ds._qb.andWhere).toHaveBeenCalledWith(
      expect.stringContaining("to"),
      expect.objectContaining({ to })
    );
  });

  it("truncates long reasons in search results", async () => {
    const longReason = "x".repeat(200);
    const ds = buildMockDataSource([makeRow({ reason: longReason })]) as any;
    const svc = new AuditLogSearchService(ds);

    const result = await svc.search({});

    expect(result.items[0].reason!.length).toBe(121); // 120 + ellipsis
  });

  it("preserves null reason", async () => {
    const ds = buildMockDataSource([makeRow({ reason: null })]) as any;
    const svc = new AuditLogSearchService(ds);

    const result = await svc.search({});

    expect(result.items[0].reason).toBeNull();
  });

  it("createdAt is serialised as an ISO string", async () => {
    const ds = buildMockDataSource([makeRow()]) as any;
    const svc = new AuditLogSearchService(ds);

    const result = await svc.search({});

    expect(result.items[0].createdAt).toBe("2024-01-15T10:00:00.000Z");
  });
});

// ---------------------------------------------------------------------------
// AuditLogSearchService — export
// ---------------------------------------------------------------------------

describe("AuditLogSearchService.export", () => {
  it("returns full UUIDs (not redacted)", async () => {
    const ds = buildMockDataSource([makeRow()]) as any;
    const svc = new AuditLogSearchService(ds);

    const rows = await svc.export({});

    expect(rows[0].id).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(rows[0].targetUserId).toBe("11111111-2222-3333-4444-555555555555");
  });

  it("returns full reason without truncation", async () => {
    const longReason = "z".repeat(300);
    const ds = buildMockDataSource([makeRow({ reason: longReason })]) as any;
    const svc = new AuditLogSearchService(ds);

    const rows = await svc.export({});

    expect(rows[0].reason).toBe(longReason);
  });

  it("caps rows at AUDIT_EXPORT_MAX_ROWS via take()", async () => {
    const ds = buildMockDataSource([]) as any;
    const svc = new AuditLogSearchService(ds);

    await svc.export({});

    expect(ds._qb.take).toHaveBeenCalledWith(AUDIT_EXPORT_MAX_ROWS);
  });

  it("throws INVALID_FILTER for an unknown action", async () => {
    const ds = buildMockDataSource([]) as any;
    const svc = new AuditLogSearchService(ds);

    await expect(svc.export({ action: "unknown" as any })).rejects.toMatchObject({
      code: "INVALID_FILTER",
    });
  });

  it("createdAt is serialised as an ISO string", async () => {
    const ds = buildMockDataSource([makeRow()]) as any;
    const svc = new AuditLogSearchService(ds);

    const rows = await svc.export({});

    expect(rows[0].createdAt).toBe("2024-01-15T10:00:00.000Z");
  });
});
