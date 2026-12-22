import request from "supertest";
import { createApp } from "../src/app";
import type { AppConfig } from "../src/config/env";
import type { AuthService } from "../src/services/auth.service";
import { logger } from "../src/observability/logger";

function createAuthServiceStub(): AuthService {
  return {
    createChallenge: async () => {
      throw new Error("Not implemented.");
    },
    verifyChallenge: async () => {
      throw new Error("Not implemented.");
    },
    getCurrentUser: async () => {
      throw new Error("Not implemented.");
    },
  } as unknown as AuthService;
}

function createConfiguredApp(
  maintenance: { enabled: boolean; message: string | null } = { enabled: false, message: null }
) {
  return createApp({
    authService: createAuthServiceStub(),
    config: {
      admin: { ipWhitelist: ["127.0.0.1"], wallets: [] },
      sorobanEscrow: { contractId: null, rpcUrl: null },
      maintenance,
    } as unknown as AppConfig,
    readinessChecks: {
      database: async () => undefined,
      redis: async () => undefined,
    },
    metricsEnabled: false,
    http: { rateLimit: { enabled: false } },
  });
}

describe("maintenance mode", () => {
  const originalAdminApiKey = process.env.ADMIN_API_KEY;
  let auditLog: jest.SpyInstance;

  beforeEach(() => {
    delete process.env.ADMIN_API_KEY;
    auditLog = jest.spyOn(logger, "info").mockImplementation(() => undefined);
  });

  function maintenanceAuditCalls(): unknown[][] {
    return auditLog.mock.calls.filter(([message]) => message === "Maintenance mode changed");
  }

  afterEach(() => {
    auditLog.mockRestore();
    if (originalAdminApiKey === undefined) {
      delete process.env.ADMIN_API_KEY;
    } else {
      process.env.ADMIN_API_KEY = originalAdminApiKey;
    }
  });

  it("requires admin authorization and allows authorized operators to inspect, enable, and clear maintenance", async () => {
    const app = createConfiguredApp();
    const forbiddenUpdate = await request(app)
      .put("/api/v1/admin/maintenance")
      .send({ enabled: true });
    expect(forbiddenUpdate.status).toBe(401);

    process.env.ADMIN_API_KEY = "test-admin-key";

    const enabled = await request(app)
      .put("/api/v1/admin/maintenance")
      .set("x-admin-key", "test-admin-key")
      .send({ enabled: true, message: "Deploying updates" })
      .expect(200);
    expect(enabled.body.data).toMatchObject({
      enabled: true,
      message: "Deploying updates",
      changedBy: "admin-api-key",
    });

    const status = await request(app)
      .get("/api/v1/admin/maintenance")
      .set("x-admin-key", "test-admin-key")
      .expect(200);
    expect(status.body.data.enabled).toBe(true);

    const clear = await request(app)
      .delete("/api/v1/admin/maintenance")
      .set("x-admin-key", "test-admin-key")
      .expect(200);
    expect(clear.body.data).toMatchObject({ enabled: false, message: null });
    expect(maintenanceAuditCalls()).toEqual([
      [
        "Maintenance mode changed",
        expect.objectContaining({ action: "enabled", actor: "admin-api-key", enabled: true }),
      ],
      [
        "Maintenance mode changed",
        expect.objectContaining({ action: "disabled", actor: "admin-api-key", enabled: false }),
      ],
    ]);
  });

  it("blocks writes with a structured 503 while health stays live and readiness reports maintenance", async () => {
    const app = createConfiguredApp();
    process.env.ADMIN_API_KEY = "test-admin-key";

    await request(app)
      .put("/api/v1/admin/maintenance")
      .set("x-admin-key", "test-admin-key")
      .send({ enabled: true, message: "Maintenance window" })
      .expect(200);

    const blocked = await request(app).post("/api/v1/invoices").send({}).expect(503);
    expect(blocked.body).toMatchObject({
      success: false,
      error: {
        code: "MAINTENANCE_MODE",
        message: "Maintenance window",
        details: { maintenance: { enabled: true, message: "Maintenance window" } },
      },
    });
    expect(blocked.body.error.details.maintenance.changedBy).toBeUndefined();

    for (const path of [
      "/api/v1/invoices/invoice-1/document",
      "/invoices/invoice-1/document",
      "/api/v1/downloads/redeem",
    ]) {
      await request(app).get(path).expect(503);
    }

    const health = await request(app).get("/health").expect(200);
    expect(health.body.data).toMatchObject({
      status: "ok",
      mode: "maintenance",
      maintenanceMode: { enabled: true },
    });
    expect(health.body.data.maintenanceMode.changedBy).toBeUndefined();

    const readiness = await request(app).get("/ready").expect(503);
    expect(readiness.body.data).toMatchObject({
      status: "maintenance",
      mode: "maintenance",
      dependencies: { database: { status: "ok" }, redis: { status: "ok" } },
    });
  });

  it("starts in maintenance mode when enabled by configuration", async () => {
    const app = createConfiguredApp({
      enabled: true,
      message: "Configured maintenance",
    });

    const blocked = await request(app).post("/api/v1/investments").send({}).expect(503);
    expect(blocked.body.error).toMatchObject({
      code: "MAINTENANCE_MODE",
      message: "Configured maintenance",
    });

    const health = await request(app).get("/health").expect(200);
    expect(health.body.data).toMatchObject({
      mode: "maintenance",
      maintenanceMode: { enabled: true, message: "Configured maintenance" },
    });
  });

  it("rejects malformed control requests without changing state", async () => {
    const app = createConfiguredApp();
    process.env.ADMIN_API_KEY = "test-admin-key";

    const response = await request(app)
      .put("/api/v1/admin/maintenance")
      .set("x-admin-key", "test-admin-key")
      .send({ enabled: "yes" })
      .expect(400);

    expect(response.body.error.code).toBe("INVALID_MAINTENANCE_REQUEST");
    const status = await request(app)
      .get("/api/v1/admin/maintenance")
      .set("x-admin-key", "test-admin-key")
      .expect(200);
    expect(status.body.data.enabled).toBe(false);
    expect(maintenanceAuditCalls()).toHaveLength(0);
  });
});
