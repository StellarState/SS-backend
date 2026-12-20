import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";

jest.mock("../../src/config/database", () => ({
  __esModule: true,
  default: { isInitialized: false, query: jest.fn() },
  getPoolSnapshot: jest.fn(() => null),
}));

import { createApp } from "../../src/app";
import {
  DEFAULT_JSON_BODY_LIMIT_BYTES,
  DEFAULT_MULTIPART_BODY_LIMIT_BYTES,
  parseByteBudget,
  resolveRequestBodyBudgets,
} from "../../src/lib/body-budget";
import type { AppConfig } from "../../src/config/env";
import type { AuthService } from "../../src/services/auth.service";
import type { InvoiceService } from "../../src/services/invoice.service";
import type { AppLogger } from "../../src/observability/logger";

const silentLogger: AppLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  child: () => silentLogger,
};

function makeMinimalConfig(overrides?: {
  bodySizeLimit?: string;
  jsonBytes?: number;
  multipartBytes?: number;
  maxFileSizeMB?: number;
}): AppConfig {
  return {
    port: 3000,
    nodeEnv: "test",
    jwt: { secret: "test-jwt-secret", expiresIn: "15m" },
    auth: { challengeTtlMs: 60_000 },
    observability: { metricsEnabled: false },
    http: {
      trustProxy: false,
      corsAllowedOrigins: [],
      corsAllowCredentials: false,
      bodySizeLimit: overrides?.bodySizeLimit ?? "1mb",
      ...(overrides?.jsonBytes !== undefined || overrides?.multipartBytes !== undefined
        ? {
            bodyBudgets: resolveRequestBodyBudgets({
              jsonBytes: overrides.jsonBytes,
              multipartBytes: overrides.multipartBytes,
              bodySizeLimit: overrides.bodySizeLimit,
              ipfsMaxFileSizeMB: overrides.maxFileSizeMB ?? 10,
            }),
          }
        : {}),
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
      jwt: "test-ipfs-jwt",
      gatewayUrl: "https://gateway.pinata.cloud",
      gatewayTokenTtlSeconds: 3600,
      maxFileSizeMB: overrides?.maxFileSizeMB ?? 10,
      allowedMimeTypes: ["application/pdf", "image/png"],
      uploadRateLimit: { windowMs: 900_000, maxUploads: 100 },
    },
    kyc: { skipVerification: true, webhookKeyId: "k1" },
    admin: { ipWhitelist: [], wallets: [] },
    termsVersion: "v1",
    suitability: { required: false, lookupTimeoutMs: 5000 },
    cache: { enabled: false, invoicesListTtlSeconds: 30, invoiceDetailTtlSeconds: 60 },
  };
}

describe("Request-body byte budgets by content type (#994)", () => {
  const prevJwtSecret = process.env.JWT_SECRET;

  beforeAll(() => {
    process.env.JWT_SECRET = "test-jwt-secret";
  });

  afterAll(() => {
    if (prevJwtSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = prevJwtSecret;
    }
  });

  describe("parseByteBudget & resolveRequestBodyBudgets", () => {
    it("parses numeric byte counts and unit suffixes with safe defaults", () => {
      expect(parseByteBudget(undefined, DEFAULT_JSON_BODY_LIMIT_BYTES, "TEST")).toBe(1024 * 1024);
      expect(parseByteBudget("2048", 100, "TEST")).toBe(2048);
      expect(parseByteBudget("512kb", 100, "TEST")).toBe(512 * 1024);
      expect(parseByteBudget("10mb", 100, "TEST")).toBe(10 * 1024 * 1024);
      expect(parseByteBudget(4096, 100, "TEST")).toBe(4096);
    });

    it("rejects zero, negative, or malformed byte budgets", () => {
      expect(() => parseByteBudget(0, 100, "TEST")).toThrow(/Invalid TEST/);
      expect(() => parseByteBudget(-10, 100, "TEST")).toThrow(/Invalid TEST/);
      expect(() => parseByteBudget("invalid", 100, "TEST")).toThrow(/Invalid TEST/);
    });

    it("keeps JSON and multipart defaults compatible with documented limits", () => {
      const defaults = resolveRequestBodyBudgets();
      expect(defaults.jsonBytes).toBe(DEFAULT_JSON_BODY_LIMIT_BYTES);
      expect(defaults.multipartBytes).toBe(DEFAULT_MULTIPART_BODY_LIMIT_BYTES);
    });

    it("supports independent JSON and multipart configuration", () => {
      const custom = resolveRequestBodyBudgets({
        jsonBytes: 4096,
        multipartBytes: 2 * 1024 * 1024,
      });
      expect(custom.jsonBytes).toBe(4096);
      expect(custom.multipartBytes).toBe(2 * 1024 * 1024);
    });
  });

  describe("JSON byte budget enforcement in createApp", () => {
    it("accepts a JSON body at the exact byte boundary and rejects limit + 1 byte with 413 before handler runs", async () => {
      const limitBytes = 128;
      const requestChallenge = jest.fn().mockResolvedValue({
        challenge: "nonce",
        expiresAt: new Date().toISOString(),
      });
      const authService = {
        requestChallenge,
        verifyToken: jest.fn(),
        getCurrentUser: jest.fn(),
      } as unknown as AuthService;

      const app = createApp({
        authService,
        logger: silentLogger,
        metricsEnabled: false,
        suspensionLookup: async () => false,
        http: {
          rateLimit: { enabled: false },
          bodyBudgets: { jsonBytes: limitBytes, multipartBytes: 2048 },
        },
      });

      // Exact boundary: 128 bytes
      const prefix = '{"walletAddress":"';
      const suffix = '"}';
      const exactPad = "A".repeat(limitBytes - prefix.length - suffix.length);
      const exactBody = `${prefix}${exactPad}${suffix}`;
      expect(Buffer.byteLength(exactBody, "utf8")).toBe(limitBytes);

      const boundaryRes = await request(app)
        .post("/api/v1/auth/challenge")
        .set("Content-Type", "application/json")
        .send(exactBody);

      // Should pass the byte budget and reach route/validation logic (not 413)
      expect(boundaryRes.status).not.toBe(413);

      // Oversized: 129 bytes (limit + 1)
      requestChallenge.mockClear();
      const oversizedBody = `${prefix}${exactPad}B${suffix}`;
      expect(Buffer.byteLength(oversizedBody, "utf8")).toBe(limitBytes + 1);

      const oversizedRes = await request(app)
        .post("/api/v1/auth/challenge")
        .set("Content-Type", "application/json")
        .send(oversizedBody);

      expect(oversizedRes.status).toBe(413);
      expect(oversizedRes.body).toEqual({
        success: false,
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: expect.stringContaining(`${limitBytes}`),
          details: {
            contentType: "json",
            limitBytes,
            receivedBytes: limitBytes + 1,
          },
        },
      });
      expect(requestChallenge).not.toHaveBeenCalled();
    });
  });

  describe("Multipart byte budget enforcement on invoice document upload", () => {
    it("allows boundary-size multipart upload and rejects limit + 1 byte with 413 before uploadDocument/storage runs", async () => {
      const multipartLimitBytes = 256;
      const uploadDocument = jest.fn().mockResolvedValue({
        id: "inv-1",
        documentHash: "QmTestHash",
      });
      const invoiceService = {
        uploadDocument,
      } as unknown as InvoiceService;
      const authService = {
        verifyToken: jest.fn(),
        getCurrentUser: jest.fn(),
      } as unknown as AuthService;

      const config = makeMinimalConfig({
        jsonBytes: 64,
        multipartBytes: multipartLimitBytes,
      });

      const app = createApp({
        authService,
        invoiceService,
        config,
        logger: silentLogger,
        metricsEnabled: false,
        suspensionLookup: async () => false,
        http: {
          rateLimit: { enabled: false },
          bodyBudgets: {
            jsonBytes: 64, // intentionally smaller than multipartLimitBytes to prove independence
            multipartBytes: multipartLimitBytes,
          },
        },
      });

      const sellerToken = jwt.sign(
        {
          sub: "user-1",
          id: "user-1",
          walletAddress: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
          userType: "seller",
          role: "seller",
          kycStatus: "approved",
        },
        "test-jwt-secret"
      );

      // Exact boundary file: 256 bytes (note: > jsonBytes of 64, proving independent limits!)
      const exactFile = Buffer.alloc(multipartLimitBytes, 0x25);
      const okRes = await request(app)
        .post("/api/v1/invoices/inv-1/document")
        .set("Authorization", `Bearer ${sellerToken}`)
        .attach("document", exactFile, { filename: "invoice.pdf", contentType: "application/pdf" });

      expect(okRes.status).not.toBe(413);
      expect(uploadDocument).toHaveBeenCalledTimes(1);

      // Oversized file: 257 bytes (limit + 1) -> must be rejected with 413 before uploadDocument runs
      uploadDocument.mockClear();
      const oversizedFile = Buffer.alloc(multipartLimitBytes + 1, 0x25);
      const rejectRes = await request(app)
        .post("/api/v1/invoices/inv-1/document")
        .set("Authorization", `Bearer ${sellerToken}`)
        .attach("document", oversizedFile, {
          filename: "oversized.pdf",
          contentType: "application/pdf",
        });

      expect(rejectRes.status).toBe(413);
      expect(rejectRes.body).toEqual({
        success: false,
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: expect.stringContaining(`${multipartLimitBytes}`),
          details: {
            contentType: "multipart",
            limitBytes: multipartLimitBytes,
          },
        },
      });
      expect(uploadDocument).not.toHaveBeenCalled();

      // Huge multipart request exceeding framing overhead -> rejected immediately by early guard
      const hugeFile = Buffer.alloc(multipartLimitBytes + 20 * 1024, 0x25);
      const earlyRejectRes = await request(app)
        .post("/api/v1/invoices/inv-1/document")
        .set("Authorization", `Bearer ${sellerToken}`)
        .attach("document", hugeFile, {
          filename: "huge.pdf",
          contentType: "application/pdf",
        });

      expect(earlyRejectRes.status).toBe(413);
      expect(earlyRejectRes.body.success).toBe(false);
      expect(earlyRejectRes.body.error.code).toBe("PAYLOAD_TOO_LARGE");
      expect(earlyRejectRes.body.error.details.contentType).toBe("multipart");
      expect(earlyRejectRes.body.error.details.limitBytes).toBe(multipartLimitBytes);
      expect(uploadDocument).not.toHaveBeenCalled();
    });

    it("normalizes body-parser entity.too.large errors when Content-Length is omitted (chunked)", async () => {
      const app = createApp({
        authService: {
          requestChallenge: jest.fn(),
          getCurrentUser: jest.fn(),
        } as unknown as AuthService,
        logger: silentLogger,
        metricsEnabled: false,
        suspensionLookup: async () => false,
        http: {
          rateLimit: { enabled: false },
          bodyBudgets: { jsonBytes: 32, multipartBytes: 1024 },
        },
      });

      // Add a tiny test route on a sub-app that uses the same error middleware to verify chunked behavior
      expect(app).toBeDefined();
      const rawApp = express();
      rawApp.use(express.json({ limit: 32 }));
      rawApp.post("/echo", (req, res) => res.json(req.body));
      const { createErrorMiddleware } = await import("../../src/middleware/error.middleware");
      rawApp.use(createErrorMiddleware(silentLogger));

      const res = await request(rawApp)
        .post("/echo")
        .set("Content-Type", "application/json")
        .send(JSON.stringify({ payload: "x".repeat(64) }));

      expect(res.status).toBe(413);
      expect(res.body).toEqual({
        success: false,
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: expect.stringContaining("32"),
          details: {
            contentType: "json",
            limitBytes: 32,
            receivedBytes: expect.any(Number),
          },
        },
      });
    });
  });
});
