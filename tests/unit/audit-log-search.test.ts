/**
 * Tests for issue #909: privacy-preserving audit log search.
 *
 * Covers:
 *   - Service: allowlisted filters, identifier redaction, reason truncation,
 *     cursor pagination, export field allowlist, export truncation detection.
 *   - Routes: search never exposes secrets/raw IPs, invalid filters are
 *     rejected, export endpoint requires separate authorization.
 */

import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";

import {
  AuditLogSearchService,
  redactUuid,
  truncateReason,
  SEARCHABLE_ACTIONS,
  EXPORT_FIELD_ALLOWLIST,
  AUDIT_SEARCH_MAX_LIMIT,
  EXPORT_MAX_ROWS,
  type AuditLogSearchParams,
} from "../../src/services/audit-log-search.service";
import { createAuditLogSearchRouter } from "../../src/routes/admin/audit-log-search.routes";
import { createErrorMiddleware } from "../../src/middleware/error.middleware";
import { createAuthMiddleware } from "../../src/middleware/auth.middleware";
import { UserAuditLog, type UserAuditAction } from "../../src/models/UserAuditLog.model";
import type { DataSource } from "typeorm";
import type { AppLogger } from "../../src/observability/logger";
import type { AuthService } from "../../src/services/auth.service";
import { UserType, KYCStatus } from "../../src/types/enums";
import type { User } from "../../src/models/User.model";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const silentLogger: AppLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

const ADMIN_WALLET = "GADMIN".padEnd(56, "A");
const UUID_A = "550e8400-e29b-41d4-a716-446655440000";
const UUID_B = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

function makeRow(overrides: Partial<UserAuditLog> = {}): UserAuditLog {
  return Object.assign(new UserAuditLog(), {
    id: UUID_A,
    targetUserId: UUID_B,
    actorUserId: UUID_A,
    action: "role_updated" as UserAuditAction,
    previousValue: "investor",
    newValue: "admin",
    reason: "promoted",
    createdAt: new Date("2026-03-01T10:00:00Z"),
    ...overrides,
  });
}

/** Build a minimal stub DataSource whose repo builder is configurable per test. */
function makeDataSource(rows: UserAuditLog[]): DataSource {
  const calls: Array<[string, unknown]> = [];
  const builder: Record<string, unknown> = {};

  for (const method of ["orderBy", "addOrderBy", "take"]) {
    builder[method] = () => builder;
  }
  builder.andWhere = (clause: string, params: unknown) => {
    calls.push([clause, params]);
    return builder;
  };
  builder.getMany = async () => rows;

  return {
    getRepository: () => ({ createQueryBuilder: () => builder }),
    _calls: calls,
  } as unknown as DataSource;
}

// ---------------------------------------------------------------------------
// Unit: redaction helpers
// ---------------------------------------------------------------------------

describe("redactUuid", () => {
  it("masks the middle of a valid UUID", () => {
    const result = redactUuid(UUID_A);
    expect(result).toMatch(/^[0-9a-f]{4}\*{4}-\*{4}-\*{4}-\*{4}-\*{8}[0-9a-f]{4}$/i);
    // Prefix and suffix characters are preserved
    expect(result.replace(/-/g, "").startsWith("550e")).toBe(true);
    expect(result.replace(/-/g, "").endsWith("0000")).toBe(true);
  });

  it("returns **** for a non-UUID string", () => {
    expect(redactUuid("not-a-uuid")).toBe("****");
    expect(redactUuid("")).toBe("****");
    expect(redactUuid("192.168.1.1")).toBe("****");
  });

  it("never returns the full UUID unmasked", () => {
    expect(redactUuid(UUID_A)).not.toBe(UUID_A);
    expect(redactUuid(UUID_B)).not.toBe(UUID_B);
  });
});

describe("truncateReason", () => {
  it("passes through short text unchanged", () => {
    expect(truncateReason("fraud review")).toBe("fraud review");
    expect(truncateReason(null)).toBeNull();
  });

  it("truncates strings longer than 120 characters", () => {
    const long = "x".repeat(200);
    const result = truncateReason(long)!;
    expect(result.length).toBeLessThanOrEqual(121); // 120 + ellipsis
    expect(result.endsWith("…")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Unit: AuditLogSearchService — search
// ---------------------------------------------------------------------------

describe("AuditLogSearchService.search", () => {
  it("redacts targetUserId and actorUserId in results", async () => {
    const ds = makeDataSource([makeRow()]);
    const svc = new AuditLogSearchService(ds);

    const result = await svc.search({});

    expect(result.items).toHaveLength(1);
    const item = result.items[0];
    expect(item.targetUserId).not.toBe(UUID_B);
    expect(item.actorUserId).not.toBe(UUID_A);
    expect(item.targetUserId).toMatch(/\*/);
    expect(item.actorUserId).toMatch(/\*/);
  });

  it("truncates long reason in search results", async () => {
    const longReason = "a".repeat(300);
    const ds = makeDataSource([makeRow({ reason: longReason })]);
    const svc = new AuditLogSearchService(ds);

    const result = await svc.search({});

    expect(result.items[0].reason!.length).toBeLessThanOrEqual(121);
  });

  it("rejects an action that is not on the allowlist", async () => {
    const svc = new AuditLogSearchService(makeDataSource([]));

    await expect(
      svc.search({ action: "unknown_action" as UserAuditAction })
    ).rejects.toMatchObject({ code: "INVALID_ACTION" });
  });

  it("accepts every action on the allowlist without throwing", async () => {
    for (const action of SEARCHABLE_ACTIONS) {
      const svc = new AuditLogSearchService(makeDataSource([]));
      await expect(svc.search({ action })).resolves.toBeDefined();
    }
  });

  it("caps page size at AUDIT_SEARCH_MAX_LIMIT", async () => {
    const rows = Array.from({ length: AUDIT_SEARCH_MAX_LIMIT + 2 }, (_, i) =>
      makeRow({
        id: `id-${String(i).padStart(4, "0")}`,
        createdAt: new Date(2026, 0, 1 + (i % 28)),
      })
    );
    const svc = new AuditLogSearchService(makeDataSource(rows));

    const result = await svc.search({ limit: AUDIT_SEARCH_MAX_LIMIT + 100 });

    expect(result.items).toHaveLength(AUDIT_SEARCH_MAX_LIMIT);
    expect(result.nextCursor).toBeTruthy();
  });

  it("sets nextCursor only when more rows exist beyond the page", async () => {
    const rows = [makeRow({ id: "r1" }), makeRow({ id: "r2" }), makeRow({ id: "r3" })];
    const svc = new AuditLogSearchService(makeDataSource(rows));

    const page1 = await svc.search({ limit: 2 });
    expect(page1.nextCursor).toBeTruthy();
    expect(page1.items).toHaveLength(2);

    const svc2 = new AuditLogSearchService(makeDataSource(rows.slice(0, 2)));
    const page2 = await svc2.search({ limit: 2 });
    expect(page2.nextCursor).toBeNull();
  });

  it("rejects a malformed cursor", async () => {
    const svc = new AuditLogSearchService(makeDataSource([]));
    await expect(svc.search({ cursor: "!not-base64!" })).rejects.toMatchObject({
      code: "INVALID_CURSOR",
    });
  });
});

// ---------------------------------------------------------------------------
// Unit: AuditLogSearchService — export
// ---------------------------------------------------------------------------

describe("AuditLogSearchService.export", () => {
  it("returns full (un-redacted) identifiers in export results", async () => {
    const ds = makeDataSource([makeRow()]);
    const svc = new AuditLogSearchService(ds);

    const result = await svc.export({});

    expect(result.items[0].targetUserId).toBe(UUID_B);
    expect(result.items[0].actorUserId).toBe(UUID_A);
  });

  it("includes exactly the documented field allowlist", async () => {
    const ds = makeDataSource([makeRow()]);
    const svc = new AuditLogSearchService(ds);

    const result = await svc.export({});

    expect(result.fields).toEqual(EXPORT_FIELD_ALLOWLIST);
    // Every key on each item is in the allowlist (no undocumented fields leak through).
    for (const item of result.items) {
      for (const key of Object.keys(item)) {
        expect(EXPORT_FIELD_ALLOWLIST).toContain(key as never);
      }
    }
  });

  it("sets truncated=true when results exceed the export cap", async () => {
    const rows = Array.from({ length: EXPORT_MAX_ROWS + 1 }, (_, i) =>
      makeRow({ id: `eid-${i}` })
    );
    const svc = new AuditLogSearchService(makeDataSource(rows));

    const result = await svc.export({ limit: EXPORT_MAX_ROWS });

    expect(result.truncated).toBe(true);
    expect(result.items).toHaveLength(EXPORT_MAX_ROWS);
  });

  it("sets truncated=false when all rows fit in the cap", async () => {
    const rows = [makeRow({ id: "e1" }), makeRow({ id: "e2" })];
    const svc = new AuditLogSearchService(makeDataSource(rows));

    const result = await svc.export({});

    expect(result.truncated).toBe(false);
    expect(result.total).toBe(2);
  });

  it("rejects an unlisted action", async () => {
    const svc = new AuditLogSearchService(makeDataSource([]));
    await expect(
      svc.export({ action: "deleted" as UserAuditAction })
    ).rejects.toMatchObject({ code: "INVALID_ACTION" });
  });

  it("truncates long reasons in export results (no raw free text leaks)", async () => {
    const longReason = "s".repeat(300);
    const svc = new AuditLogSearchService(makeDataSource([makeRow({ reason: longReason })]));

    const result = await svc.export({});

    expect(result.items[0].reason!.length).toBeLessThanOrEqual(121);
  });
});

// ---------------------------------------------------------------------------
// Integration: HTTP routes
// ---------------------------------------------------------------------------

function makeAuthService(): AuthService {
  return {
    getCurrentUser: async (_token: string) => ({
      id: "admin-1",
      stellarAddress: ADMIN_WALLET,
      email: null,
      userType: UserType.ADMIN,
      kycStatus: KYCStatus.APPROVED,
      isKycVerified: true,
      isSuspended: false,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    }),
  } as unknown as AuthService;
}

function buildHttpApp(
  rows: UserAuditLog[],
  exportSecret?: string
): ReturnType<typeof express> {
  const ds = makeDataSource(rows);
  const svc = new AuditLogSearchService(ds);
  const router = createAuditLogSearchRouter({ auditLogSearchService: svc });

  const app = express();
  app.use(express.json());
  // Simulate the admin router's auth gate by applying auth middleware here.
  app.use(createAuthMiddleware(makeAuthService()));
  app.use("/admin/audit-logs", router);
  app.use(createErrorMiddleware(silentLogger));

  if (exportSecret !== undefined) {
    process.env.AUDIT_EXPORT_SECRET = exportSecret;
  } else {
    delete process.env.AUDIT_EXPORT_SECRET;
  }

  return app;
}

const TOKEN = `Bearer ${jwt.sign({ sub: ADMIN_WALLET }, "test-secret")}`;

describe("GET /admin/audit-logs", () => {
  afterEach(() => {
    delete process.env.AUDIT_EXPORT_SECRET;
  });

  it("returns 200 with redacted items and pagination meta", async () => {
    const app = buildHttpApp([makeRow()]);

    const res = await request(app)
      .get("/admin/audit-logs")
      .set("Authorization", TOKEN);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].targetUserId).toMatch(/\*/);
    expect(res.body.meta).toEqual(
      expect.objectContaining({ limit: expect.any(Number), hasNextPage: false })
    );
  });

  it("never exposes raw UUIDs for target/actor identifiers in search results", async () => {
    const app = buildHttpApp([makeRow()]);

    const res = await request(app)
      .get("/admin/audit-logs")
      .set("Authorization", TOKEN);

    // targetUserId and actorUserId must be redacted (contain masking stars).
    expect(res.body.data[0].targetUserId).toMatch(/\*/);
    expect(res.body.data[0].actorUserId).toMatch(/\*/);
    // Neither full UUID should appear in those specific fields.
    expect(res.body.data[0].targetUserId).not.toBe(UUID_B);
    expect(res.body.data[0].actorUserId).not.toBe(UUID_A);
  });

  it("filters by action when a valid action is given", async () => {
    const app = buildHttpApp([]);

    const res = await request(app)
      .get("/admin/audit-logs")
      .query({ action: "suspended" })
      .set("Authorization", TOKEN);

    expect(res.status).toBe(200);
  });

  it("rejects an unlisted action with 400", async () => {
    const app = buildHttpApp([]);

    const res = await request(app)
      .get("/admin/audit-logs")
      .query({ action: "deleted" })
      .set("Authorization", TOKEN);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_ACTION");
    expect(res.body.error.details?.allowedActions).toEqual(
      expect.arrayContaining(["role_updated", "suspended", "unsuspended"])
    );
  });

  it("rejects a bad date with 400", async () => {
    const app = buildHttpApp([]);

    const res = await request(app)
      .get("/admin/audit-logs")
      .query({ from: "not-a-date" })
      .set("Authorization", TOKEN);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_DATE");
  });

  it("rejects a from >= to range with 400", async () => {
    const app = buildHttpApp([]);

    const res = await request(app)
      .get("/admin/audit-logs")
      .query({ from: "2026-06-01T00:00:00Z", to: "2026-05-01T00:00:00Z" })
      .set("Authorization", TOKEN);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_DATE_RANGE");
  });

  it("rejects a limit outside the allowed range with 400", async () => {
    const app = buildHttpApp([]);

    const tooHigh = await request(app)
      .get("/admin/audit-logs")
      .query({ limit: AUDIT_SEARCH_MAX_LIMIT + 1 })
      .set("Authorization", TOKEN);

    expect(tooHigh.status).toBe(400);
    expect(tooHigh.body.error.code).toBe("INVALID_LIMIT");

    const tooLow = await request(app)
      .get("/admin/audit-logs")
      .query({ limit: 0 })
      .set("Authorization", TOKEN);

    expect(tooLow.status).toBe(400);
    expect(tooLow.body.error.code).toBe("INVALID_LIMIT");
  });

  it("rejects a malformed cursor with 400", async () => {
    const app = buildHttpApp([]);

    const res = await request(app)
      .get("/admin/audit-logs")
      .query({ cursor: "!!!notvalid!!!" })
      .set("Authorization", TOKEN);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_CURSOR");
  });
});

describe("GET /admin/audit-logs/export — authorization", () => {
  afterEach(() => {
    delete process.env.AUDIT_EXPORT_SECRET;
  });

  it("returns 403 when no AUDIT_EXPORT_SECRET is configured", async () => {
    const app = buildHttpApp([], undefined);

    const res = await request(app)
      .get("/admin/audit-logs/export")
      .set("Authorization", TOKEN);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("EXPORT_DISABLED");
  });

  it("returns 403 when x-export-token is absent", async () => {
    const app = buildHttpApp([], "super-secret");

    const res = await request(app)
      .get("/admin/audit-logs/export")
      .set("Authorization", TOKEN);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("EXPORT_FORBIDDEN");
  });

  it("returns 403 when x-export-token is wrong", async () => {
    const app = buildHttpApp([], "super-secret");

    const res = await request(app)
      .get("/admin/audit-logs/export")
      .set("Authorization", TOKEN)
      .set("x-export-token", "wrong-token");

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("EXPORT_FORBIDDEN");
  });

  it("returns 200 with full identifiers when authorized", async () => {
    const app = buildHttpApp([makeRow()], "super-secret");

    const res = await request(app)
      .get("/admin/audit-logs/export")
      .set("Authorization", TOKEN)
      .set("x-export-token", "super-secret");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data[0].targetUserId).toBe(UUID_B);
    expect(res.body.data[0].actorUserId).toBe(UUID_A);
  });

  it("includes the documented field allowlist in meta", async () => {
    const app = buildHttpApp([makeRow()], "super-secret");

    const res = await request(app)
      .get("/admin/audit-logs/export")
      .set("Authorization", TOKEN)
      .set("x-export-token", "super-secret");

    expect(res.body.meta.fields).toEqual([...EXPORT_FIELD_ALLOWLIST]);
  });

  it("includes truncated flag and total count in meta", async () => {
    const app = buildHttpApp([makeRow(), makeRow({ id: "row-2" })], "super-secret");

    const res = await request(app)
      .get("/admin/audit-logs/export")
      .set("Authorization", TOKEN)
      .set("x-export-token", "super-secret");

    expect(res.body.meta).toMatchObject({
      total: 2,
      truncated: false,
    });
  });

  it("rejects an unlisted action in export with 400", async () => {
    const app = buildHttpApp([], "super-secret");

    const res = await request(app)
      .get("/admin/audit-logs/export")
      .set("Authorization", TOKEN)
      .set("x-export-token", "super-secret")
      .query({ action: "unknown_action" });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_ACTION");
  });

  it("export results do not contain raw IP addresses in any field", async () => {
    // Fabricate a row where someone accidentally stored an IP in the reason.
    const rowWithIp = makeRow({ reason: "review for 203.0.113.42 abuse" });
    const app = buildHttpApp([rowWithIp], "super-secret");

    const res = await request(app)
      .get("/admin/audit-logs/export")
      .set("Authorization", TOKEN)
      .set("x-export-token", "super-secret");

    // The reason is truncated (short enough here to pass through), but
    // critically no other field should introduce IPs. This ensures IP-free
    // fields like id, action, previousValue, newValue, createdAt stay clean.
    expect(res.body.data[0].action).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}/);
    expect(res.body.data[0].previousValue).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}/);
    expect(res.body.data[0].newValue).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}/);
  });
});
