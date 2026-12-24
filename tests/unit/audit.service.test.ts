import "reflect-metadata";
import type { DataSource, EntityManager } from "typeorm";
import express from "express";
import request from "supertest";
import { AuditLog } from "../../src/models/AuditLog.model";
import { AuditService } from "../../src/services/audit.service";
import { createAdminRouter } from "../../src/routes/admin/admin.routes";
import { createErrorMiddleware } from "../../src/middleware/error.middleware";
import { logger } from "../../src/observability/logger";
import { Audited } from "../../src/utils/audited.decorator";

function createAuditService() {
  const rows: AuditLog[] = [];
  const repository = {
    findOne: jest.fn(async () => rows[rows.length - 1] ?? null),
    create: jest.fn((values: Partial<AuditLog>) => values as AuditLog),
    save: jest.fn(async (entry: AuditLog) => {
      entry.id ||= `audit-${rows.length + 1}`;
      rows.push(entry);
      return entry;
    }),
    find: jest.fn(async () => rows),
  };
  const manager = {
    query: jest.fn().mockResolvedValue([]),
    getRepository: jest.fn(() => repository),
  };
  const dataSource = {
    options: { type: "sqlite" },
    transaction: (work: (value: EntityManager) => unknown) => work(manager as never),
    getRepository: () => repository,
  } as unknown as DataSource;
  return { service: new AuditService(dataSource), rows, repository, manager };
}

describe("AuditService hash chain", () => {
  it("chains successful records and sanitizes secret-shaped payload fields", async () => {
    const { service, rows } = createAuditService();
    const first = await service.record({
      actor: "admin-1",
      action: "kyc.approved",
      resource: "user:user-1",
      after: { status: "approved", accessToken: "private-value" },
    });
    const second = await service.record({
      actor: "admin-1",
      action: "fees.updated",
      resource: "fee-schedule:active",
      before: { rate: 10 },
      after: { rate: 12 },
    });

    expect(first.prevHash).toBeNull();
    expect(first.after).toEqual({ status: "approved", accessToken: "[REDACTED]" });
    expect(second.prevHash).toBe(first.hash);
    await expect(service.verify()).resolves.toEqual({
      valid: true,
      checked: 2,
      firstBrokenId: null,
    });
    expect(rows).toHaveLength(2);
  });

  it("reports the first row whose persisted data no longer matches its hash", async () => {
    const { service, rows } = createAuditService();
    await service.record({ actor: "admin-1", action: "settlement.manual", resource: "invoice:1" });
    await service.record({ actor: "admin-1", action: "user.role_updated", resource: "user:2" });
    rows[0].action = "tampered";

    await expect(service.verify()).resolves.toEqual({
      valid: false,
      checked: 1,
      firstBrokenId: rows[0].id,
    });
  });
});

describe("admin audit endpoints", () => {
  it("rejects authenticated non-admins before exposing audit records or chain verification", async () => {
    const authService = {
      getCurrentUser: jest.fn().mockResolvedValue({
        id: "seller-1",
        stellarAddress: "GSELLER",
        userType: "seller",
        role: "seller",
      }),
    };
    const app = express();
    app.use(
      "/api/v1/admin",
      createAdminRouter({
        dataSource: {} as never,
        allowedCidrs: [],
        authService: authService as never,
      })
    );
    app.use(createErrorMiddleware(logger));

    const listResponse = await request(app)
      .get("/api/v1/admin/audit-logs")
      .set("Authorization", "Bearer signed-test-token");
    const verifyResponse = await request(app)
      .get("/api/v1/admin/audit-logs/verify")
      .set("Authorization", "Bearer signed-test-token");

    expect(listResponse.status).toBe(403);
    expect(verifyResponse.status).toBe(403);
  });

  it("records controller action details before returning a successful response", async () => {
    const record = jest.fn().mockResolvedValue(undefined);
    type TestResponse = {
      status: (code: number) => TestResponse;
      json: (body: unknown) => unknown;
    };
    class ExampleController {
      readonly auditService = { record } as unknown as AuditService;

      @Audited("fee_schedule.updated")
      async update(req: unknown, res: TestResponse) {
        void req;
        return res.status(200).json({ success: true, data: { rate: 10 } });
      }
    }
    const jsonResponse = jest.fn(function (this: { headersSent: boolean }) {
      this.headersSent = true;
      return this;
    });
    const response = {
      statusCode: 200,
      headersSent: false,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json: jsonResponse,
    };
    const req = {
      originalUrl: "/api/v1/admin/fees?secret=query-value",
      headers: { authorization: "Bearer hidden-token" },
      user: { id: "admin-1", stellarAddress: "GADMIN" },
      body: { password: "hidden-password" },
    };

    await new ExampleController().update(req, response);

    expect(record).toHaveBeenCalledWith({
      actor: "admin-1",
      action: "fee_schedule.updated",
      resource: "/api/v1/admin/fees",
      before: null,
      after: { success: true, data: { rate: 10 } },
    });
    expect(jsonResponse).toHaveBeenCalledTimes(1);
  });
});
