import request from "supertest";

jest.mock("../../src/config/database", () => ({
  __esModule: true,
  default: { isInitialized: false, query: jest.fn() },
  getPoolSnapshot: jest.fn(() => null),
}));

import { createApp } from "../../src/app";
import {
  CorsOriginService,
  assertValidCorsOrigins,
  validateCorsOrigin,
  validateCorsOrigins,
} from "../../src/services/cors-origin.service";
import type { AppConfig } from "../../src/config/env";
import type { AuthService } from "../../src/services/auth.service";
import type { AppLogger } from "../../src/observability/logger";

const mockLogger: AppLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  child: () => mockLogger,
};

function makeAdminConfig(origins: string[]): AppConfig {
  return {
    port: 3000,
    nodeEnv: "test",
    jwt: { secret: "test-secret", expiresIn: "15m" },
    auth: { challengeTtlMs: 60_000 },
    observability: { metricsEnabled: false },
    http: {
      trustProxy: false,
      corsAllowedOrigins: origins,
      corsNextAllowedOrigins: [],
      corsAllowCredentials: true,
      bodySizeLimit: "1mb",
      shutdownTimeoutMs: 15_000,
      rateLimit: { enabled: false, windowMs: 60_000, max: 100 },
    },
    redis: { url: "redis://localhost:6379" },
    rateLimits: {
      enabled: false,
      auth: { ip: { windowMs: 60_000, max: 100 }, wallet: { windowMs: 60_000, max: 100 } },
      invest: { ip: { windowMs: 60_000, max: 100 }, wallet: { windowMs: 60_000, max: 100 } },
      invoiceSubmit: {
        ip: { windowMs: 60_000, max: 100 },
        wallet: { windowMs: 60_000, max: 100 },
      },
    },
    reconciliation: {
      enabled: false,
      intervalMs: 30_000,
      batchSize: 25,
      gracePeriodMs: 60_000,
      maxRuntimeMs: 10_000,
    },
    maturity: { enabled: false, intervalMs: 300_000, batchSize: 50 },
    maintenance: { enabled: false, message: null },
    secondaryMarket: { lockUpPeriodSeconds: 0, expirySweepIntervalMs: 300_000 },
    sorobanIndexer: { enabled: false, intervalMs: 10_000, lagAlertThresholdLedgers: 1000 },
    stellar: { network: "testnet", networkPassphrase: "Test SDF Network ; September 2015" },
    sorobanEscrow: { enabled: false, contractId: null, fundingMode: "wallet_xdr", rpcUrl: null },
    ipfs: {
      apiUrl: "https://api.pinata.cloud",
      jwt: "test",
      gatewayUrl: "https://gateway.pinata.cloud",
      gatewayTokenTtlSeconds: 3600,
      maxFileSizeMB: 10,
      allowedMimeTypes: ["application/pdf"],
      uploadRateLimit: { windowMs: 900_000, maxUploads: 10 },
    },
    kyc: { skipVerification: true, webhookKeyId: "k1" },
    admin: { ipWhitelist: ["127.0.0.1/32", "::1/128", "::ffff:127.0.0.1/128"], wallets: [] },
    termsVersion: "v1",
    suitability: { required: false, lookupTimeoutMs: 5000 },
    cache: { enabled: false, invoicesListTtlSeconds: 30, invoiceDetailTtlSeconds: 60 },
  };
}

describe("CORS origin rotation and validation (#911)", () => {
  const prevAdminKey = process.env.ADMIN_API_KEY;

  beforeAll(() => {
    process.env.ADMIN_API_KEY = "test-admin-cors-key";
  });

  afterAll(() => {
    if (prevAdminKey === undefined) {
      delete process.env.ADMIN_API_KEY;
    } else {
      process.env.ADMIN_API_KEY = prevAdminKey;
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("Origin validation", () => {
    it("accepts valid http/https origins and normalizes casing/default ports", () => {
      expect(validateCorsOrigin("https://App.Example.com")).toEqual({
        ok: true,
        origin: "https://app.example.com",
      });
      expect(validateCorsOrigin("http://localhost:5173")).toEqual({
        ok: true,
        origin: "http://localhost:5173",
      });
      expect(validateCorsOrigin("https://example.com:443")).toEqual({
        ok: true,
        origin: "https://example.com",
      });
    });

    it("rejects wildcard, non-HTTP(S), credentialed, path, query, and malformed origins", () => {
      const badOrigins = [
        "*",
        "https://*.example.com",
        "http://example.com/*",
        "ftp://example.com",
        "javascript:alert(1)",
        "null",
        "not-a-url",
        "https://user:pass@example.com",
        "https://example.com/path",
        "https://example.com/",
        "https://example.com?foo=bar",
        "https://example.com#frag",
        "",
      ];

      for (const bad of badOrigins) {
        const res = validateCorsOrigin(bad);
        expect(res.ok).toBe(false);
      }

      const listCheck = validateCorsOrigins(["https://valid.example.com", "https://*.bad.com"]);
      expect(listCheck.valid).toBe(false);
      expect(listCheck.errors).toHaveLength(1);
      expect(() => assertValidCorsOrigins(["*"])).toThrow(/Invalid CORS_ALLOWED_ORIGINS/);
    });
  });

  describe("Live rotation, staging, promotion, rollback, and audit", () => {
    function buildTestApp(initialOrigins: string[]) {
      const authService = {
        getCurrentUser: jest.fn(),
        requestChallenge: jest.fn(),
      } as unknown as AuthService;

      return createApp({
        authService,
        config: makeAdminConfig(initialOrigins),
        logger: mockLogger,
        metricsEnabled: false,
        suspensionLookup: async () => false,
        http: {
          corsAllowedOrigins: initialOrigins,
          corsAllowCredentials: true,
          rateLimit: { enabled: false },
        },
      });
    }

    it("validates candidate origins without mutating active state", async () => {
      const app = buildTestApp(["https://v1.example.com"]);

      const badRes = await request(app)
        .post("/api/v1/admin/cors/validate")
        .set("x-admin-key", "test-admin-cors-key")
        .send({ origins: ["https://v2.example.com", "https://*.wildcard.com"] });

      expect(badRes.status).toBe(400);
      expect(badRes.body.success).toBe(false);
      expect(badRes.body.error.code).toBe("INVALID_CORS_ORIGIN");
      expect(badRes.body.data.errors).toHaveLength(1);

      const goodRes = await request(app)
        .post("/api/v1/admin/cors/validate")
        .set("x-admin-key", "test-admin-cors-key")
        .send({ origins: ["https://V2.example.com", "https://v2.example.com"] });

      expect(goodRes.status).toBe(200);
      expect(goodRes.body.success).toBe(true);
      expect(goodRes.body.data.normalized).toEqual(["https://v2.example.com"]);

      // Active state unchanged
      const statusRes = await request(app)
        .get("/api/v1/admin/cors")
        .set("x-admin-key", "test-admin-cors-key");
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.data.currentOrigins).toEqual(["https://v1.example.com"]);
      expect(statusRes.body.data.nextOrigins).toEqual([]);
    });

    it("retains active origin during staging, switches on promote, restores on rollback, and audits every transition", async () => {
      const app = buildTestApp(["https://v1.example.com"]);

      // 1. Initial CORS: v1 allowed, v2 rejected
      const initV1 = await request(app).get("/health").set("Origin", "https://v1.example.com");
      expect(initV1.headers["access-control-allow-origin"]).toBe("https://v1.example.com");

      const initV2 = await request(app).get("/health").set("Origin", "https://v2.example.com");
      expect(initV2.headers["access-control-allow-origin"]).toBeUndefined();

      // 2. Reject invalid wildcard on stage without mutating state
      const badStage = await request(app)
        .put("/api/v1/admin/cors/next")
        .set("x-admin-key", "test-admin-cors-key")
        .send({ origins: ["*"], reason: "bad attempt" });
      expect(badStage.status).toBe(400);
      expect(badStage.body.error.code).toBe("INVALID_CORS_ORIGIN");

      // 3. Stage v2 as next -> BOTH v1 (current) and v2 (staged) allowed!
      const stageRes = await request(app)
        .put("/api/v1/admin/cors/next")
        .set("x-admin-key", "test-admin-cors-key")
        .send({ origins: ["https://v2.example.com"], reason: "domain migration" });

      expect(stageRes.status).toBe(200);
      expect(stageRes.body.data.status.currentOrigins).toEqual(["https://v1.example.com"]);
      expect(stageRes.body.data.status.nextOrigins).toEqual(["https://v2.example.com"]);
      expect(stageRes.body.data.status.effectiveOrigins).toEqual([
        "https://v1.example.com",
        "https://v2.example.com",
      ]);
      expect(stageRes.body.data.audit.action).toBe("stage");
      expect(stageRes.body.data.audit.reason).toBe("domain migration");

      const stagedV1 = await request(app).get("/health").set("Origin", "https://v1.example.com");
      expect(stagedV1.headers["access-control-allow-origin"]).toBe("https://v1.example.com");

      const stagedV2 = await request(app).get("/health").set("Origin", "https://v2.example.com");
      expect(stagedV2.headers["access-control-allow-origin"]).toBe("https://v2.example.com");

      // 4. Promote v2 -> ONLY v2 allowed, v1 dropped
      const promoteRes = await request(app)
        .post("/api/v1/admin/cors/promote")
        .set("x-admin-key", "test-admin-cors-key")
        .send({ reason: "cutover complete" });

      expect(promoteRes.status).toBe(200);
      expect(promoteRes.body.data.status.currentOrigins).toEqual(["https://v2.example.com"]);
      expect(promoteRes.body.data.status.nextOrigins).toEqual([]);
      expect(promoteRes.body.data.audit.action).toBe("promote");

      const promotedV1 = await request(app).get("/health").set("Origin", "https://v1.example.com");
      expect(promotedV1.headers["access-control-allow-origin"]).toBeUndefined();

      const promotedV2 = await request(app).get("/health").set("Origin", "https://v2.example.com");
      expect(promotedV2.headers["access-control-allow-origin"]).toBe("https://v2.example.com");

      // 5. Rollback -> restores v1 + staged v2 cleanly
      const rollbackRes = await request(app)
        .post("/api/v1/admin/cors/rollback")
        .set("x-admin-key", "test-admin-cors-key")
        .send({ reason: "legacy client still active" });

      expect(rollbackRes.status).toBe(200);
      expect(rollbackRes.body.data.status.currentOrigins).toEqual(["https://v1.example.com"]);
      expect(rollbackRes.body.data.status.nextOrigins).toEqual(["https://v2.example.com"]);
      expect(rollbackRes.body.data.audit.action).toBe("rollback");

      const rolledBackV1 = await request(app)
        .get("/health")
        .set("Origin", "https://v1.example.com");
      expect(rolledBackV1.headers["access-control-allow-origin"]).toBe("https://v1.example.com");

      // 6. Audit trail records all 3 transitions in reverse chronological order + logger called
      const finalStatus = await request(app)
        .get("/api/v1/admin/cors")
        .set("x-admin-key", "test-admin-cors-key");

      expect(finalStatus.status).toBe(200);
      expect(finalStatus.body.data.version).toBe(4);
      expect(finalStatus.body.data.auditTrail.map((a: { action: string }) => a.action)).toEqual([
        "rollback",
        "promote",
        "stage",
      ]);
      expect(mockLogger.info).toHaveBeenCalledWith(
        "CORS next origins staged",
        expect.objectContaining({ action: "stage" })
      );
      expect(mockLogger.info).toHaveBeenCalledWith(
        "CORS next origins promoted to current",
        expect.objectContaining({ action: "promote" })
      );
      expect(mockLogger.info).toHaveBeenCalledWith(
        "CORS origins rolled back",
        expect.objectContaining({ action: "rollback" })
      );
    });

    it("fails fast on startup when invalid origins are provided to CorsOriginService", () => {
      expect(() => new CorsOriginService({ currentOrigins: ["https://*.evil.com"] })).toThrow(
        /Wildcard origins are not allowed/
      );
      expect(
        () => new CorsOriginService({ currentOrigins: [], nextOrigins: ["not-valid"] })
      ).toThrow(/Invalid CORS_NEXT_ALLOWED_ORIGINS/);
    });
  });
});
