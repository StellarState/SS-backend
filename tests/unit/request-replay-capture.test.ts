import express from "express";
import request from "supertest";
import { RequestReplayCaptureService } from "../../src/services/request-replay-capture.service";
import { createAdminDiagnosticsReplayRouter } from "../../src/routes/admin/diagnostics-replay.routes";
import { createErrorMiddleware } from "../../src/middleware/error.middleware";
import type { AppLogger } from "../../src/observability/logger";

const silentLogger: AppLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  child: () => silentLogger,
};

const STELLAR_SECRET = "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

describe("Request replay capture for support diagnostics (#910)", () => {
  it("is opt-in by default and excludes secrets and private payload fields when enabled", () => {
    const disabled = new RequestReplayCaptureService();
    expect(disabled.isEnabled()).toBe(false);
    expect(() =>
      disabled.capture({
        actor: { id: "sup-1", role: "support" },
        correlationId: "corr-1",
        authorizationScope: "invoices:read",
        method: "POST",
        path: "/api/v1/invoices",
      })
    ).toThrow(/opt-in and currently disabled/);

    const service = new RequestReplayCaptureService({ enabled: true });
    const bundle = service.capture({
      actor: { id: "sup-1", role: "support", scopes: ["invoices:read"] },
      correlationId: "corr-123",
      authorizationScope: "invoices:read",
      method: "post",
      path: "/api/v1/invoices",
      headers: {
        Authorization: "Bearer super-secret-jwt",
        Cookie: "session=abc",
        "X-Admin-Key": "top-secret-key",
        "X-Request-Id": "corr-123",
      },
      query: { token: "raw-query-token", status: "pending" },
      body: {
        invoiceId: "inv-1",
        password: "hunter2",
        nested: {
          apiKey: "live-key",
          email: "user@example.com",
          stellarSeed: STELLAR_SECRET,
          safeNote: "timeout during submission",
        },
      },
      responseStatus: 502,
      errorCode: "UPSTREAM_TIMEOUT",
    });

    expect(bundle.headers.authorization).toBe("[REDACTED]");
    expect(bundle.headers.cookie).toBe("[REDACTED]");
    expect(bundle.headers["x-admin-key"]).toBe("[REDACTED]");
    expect(bundle.headers["x-request-id"]).toBe("corr-123");
    expect(bundle.query.token).toBe("[REDACTED]");
    expect(bundle.query.status).toBe("pending");

    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain("super-secret-jwt");
    expect(serialized).not.toContain("top-secret-key");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("live-key");
    expect(serialized).not.toContain("user@example.com");
    expect(serialized).not.toContain(STELLAR_SECRET);
    expect(serialized).toContain("timeout during submission");
  });

  it("enforces authorized support roles and scope/correlation binding on create and read", () => {
    const service = new RequestReplayCaptureService({ enabled: true });

    // Non-support role cannot create
    expect(() =>
      service.capture({
        actor: { id: "inv-user", role: "investor" },
        correlationId: "corr-1",
        authorizationScope: "invoices:read",
        method: "GET",
        path: "/api/v1/invoices",
      })
    ).toThrow(/Only authorized support roles/);

    const bundle = service.capture({
      actor: { id: "sup-1", role: "support", scopes: ["invoices:read"] },
      correlationId: "corr-bound",
      authorizationScope: "invoices:read",
      method: "GET",
      path: "/api/v1/invoices",
      deleteAfterUse: false,
    });

    // Non-support role cannot read
    expect(() => service.readBundle(bundle.id, { id: "seller-1", role: "seller" })).toThrow(
      /Only authorized support roles/
    );

    // Support role lacking required scope cannot read
    expect(() =>
      service.readBundle(bundle.id, { id: "sup-2", role: "support", scopes: ["kyc:read"] })
    ).toThrow(/lacks authorization scope/);

    // Wrong correlationId cannot read
    expect(() =>
      service.readBundle(
        bundle.id,
        { id: "sup-1", role: "support", scopes: ["invoices:read"] },
        "corr-other"
      )
    ).toThrow(/correlation ID/);

    // Matching support role + scope + correlationId succeeds
    const read = service.readBundle(
      bundle.id,
      { id: "sup-1", role: "support", scopes: ["invoices:read"] },
      "corr-bound"
    );
    expect(read.id).toBe(bundle.id);
  });

  it("denies access to expired bundles, enforces delete-after-use, and runs bounded retention cleanup", () => {
    let now = new Date("2026-07-01T12:00:00.000Z");
    const service = new RequestReplayCaptureService({
      enabled: true,
      defaultTtlMs: 60_000,
      now: () => now,
    });

    const oneTime = service.capture({
      actor: { id: "sup-1", role: "support" },
      correlationId: "corr-once",
      authorizationScope: "settlements:read",
      method: "POST",
      path: "/api/v1/settlements",
      deleteAfterUse: true,
    });

    // First read succeeds and deletes bundle
    expect(service.readBundle(oneTime.id, { id: "sup-1", role: "support" }).id).toBe(oneTime.id);
    // Second read fails with 404
    expect(() => service.readBundle(oneTime.id, { id: "sup-1", role: "support" })).toThrow(
      /not found/i
    );

    // Create 5 bundles that will expire after 60s
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const b = service.capture({
        actor: { id: "sup-1", role: "support" },
        correlationId: `corr-${i}`,
        authorizationScope: "invoices:read",
        method: "GET",
        path: `/api/v1/invoices/${i}`,
        deleteAfterUse: false,
      });
      ids.push(b.id);
    }

    // Advance past expiry -> direct access denied with 410 expired
    now = new Date("2026-07-01T12:02:00.000Z");
    expect(() => service.readBundle(ids[0], { id: "sup-1", role: "support" })).toThrow(/expired/i);

    // Bounded cleanup removes at most batchLimit (2) per call
    const sweep1 = service.cleanupExpired(2);
    expect(sweep1.removedCount).toBe(2);
    expect(sweep1.bounded).toBe(true);
    expect(sweep1.remainingCount).toBe(2);

    const sweep2 = service.cleanupExpired(10);
    expect(sweep2.removedCount).toBe(2);
    expect(sweep2.bounded).toBe(false);
    expect(sweep2.remainingCount).toBe(0);
  });

  it("exposes capture, read, and cleanup via admin diagnostics HTTP routes", async () => {
    const service = new RequestReplayCaptureService({ enabled: true });
    const app = express();
    app.use(express.json());
    app.use("/admin/diagnostics/replay", createAdminDiagnosticsReplayRouter(service));
    app.use(createErrorMiddleware(silentLogger));

    // Unauthorized role -> 403
    const forbidden = await request(app)
      .post("/admin/diagnostics/replay")
      .set("x-support-role", "investor")
      .send({
        correlationId: "corr-http",
        authorizationScope: "invoices:read",
        method: "GET",
        path: "/api/v1/invoices",
      });
    expect(forbidden.status).toBe(403);

    // Authorized support role -> 201 redacted bundle
    const created = await request(app)
      .post("/admin/diagnostics/replay")
      .set("x-support-role", "support")
      .send({
        correlationId: "corr-http",
        authorizationScope: "invoices:read",
        method: "POST",
        path: "/api/v1/invoices",
        body: { secretToken: "never-expose", invoiceId: "inv-7" },
      });
    expect(created.status).toBe(201);
    expect(created.body.data.body.secretToken).toBe("[REDACTED]");
    expect(created.body.data.body.invoiceId).toBe("inv-7");

    // Read once -> 200; read again (deleteAfterUse=true) -> 404
    const fetched = await request(app)
      .get(`/admin/diagnostics/replay/${created.body.data.id}?correlationId=corr-http`)
      .set("x-support-role", "support");
    expect(fetched.status).toBe(200);

    const secondFetch = await request(app)
      .get(`/admin/diagnostics/replay/${created.body.data.id}`)
      .set("x-support-role", "support");
    expect(secondFetch.status).toBe(404);
  });
});
