import request from "supertest";
import { createApp } from "../src/app";
import {
  createSecurityHeaderPolicies,
  getExpectedSecurityHeaders,
  getSecurityHeaderRouteGroup,
  validateSecurityHeaderPolicies,
} from "../src/config/security-headers";
import type { AuthService } from "../src/services/auth.service";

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

describe("Security header policy matrix", () => {
  const productionPolicies = createSecurityHeaderPolicies("production");
  const app = createApp({
    authService: createAuthServiceStub(),
    metricsEnabled: false,
    http: {
      nodeEnv: "production",
      corsAllowedOrigins: ["https://example.com"],
      corsAllowCredentials: true,
      rateLimit: { enabled: false },
    },
  });

  it.each([
    ["web", "/health", 200],
    ["api", "/api/v1/unknown", 404],
    ["auth", "/api/v1/auth/unknown", 404],
    ["static", "/assets/example.svg", 404],
  ] as const)("applies the %s policy to %s", async (routeGroup, path, status) => {
    const response = await request(app).get(path).expect(status);
    const expectedHeaders = getExpectedSecurityHeaders(productionPolicies[routeGroup]);

    expect(response.headers["content-security-policy"]).toBe(
      expectedHeaders["content-security-policy"]
    );
    expect(response.headers["strict-transport-security"]).toBe(
      expectedHeaders["strict-transport-security"]
    );
    expect(response.headers["x-frame-options"]).toBe(expectedHeaders["x-frame-options"]);
  });

  it("preserves configured CORS behavior alongside the security policy", async () => {
    const response = await request(app)
      .get("/health")
      .set("Origin", "https://example.com")
      .expect(200);

    expect(response.headers["access-control-allow-origin"]).toBe("https://example.com");
    expect(response.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("uses the production CSP and omits HSTS outside production", () => {
    const developmentPolicies = createSecurityHeaderPolicies("development");

    expect(
      getExpectedSecurityHeaders(developmentPolicies.web)["content-security-policy"]
    ).not.toContain("upgrade-insecure-requests");
    expect(getExpectedSecurityHeaders(developmentPolicies.web)["strict-transport-security"]).toBe(
      undefined
    );
  });

  it("omits production-only headers in non-production responses", async () => {
    const developmentPolicies = createSecurityHeaderPolicies("development");
    const developmentApp = createApp({
      authService: createAuthServiceStub(),
      metricsEnabled: false,
      http: { nodeEnv: "development", rateLimit: { enabled: false } },
    });

    const response = await request(developmentApp).get("/health").expect(200);

    expect(response.headers["content-security-policy"]).toBe(
      getExpectedSecurityHeaders(developmentPolicies.web)["content-security-policy"]
    );
    expect(response.headers["strict-transport-security"]).toBeUndefined();
  });

  it("fails policy validation when a required production header is missing", () => {
    const incompatiblePolicies = createSecurityHeaderPolicies("production");
    incompatiblePolicies.api.hsts = false;

    expect(() => validateSecurityHeaderPolicies("production", incompatiblePolicies)).toThrow(
      "production HSTS is required"
    );
  });

  it("classifies route groups consistently", () => {
    expect(getSecurityHeaderRouteGroup("/api/v1/invoices")).toBe("api");
    expect(getSecurityHeaderRouteGroup("/auth/challenge")).toBe("auth");
    expect(getSecurityHeaderRouteGroup("/static/app.css")).toBe("static");
    expect(getSecurityHeaderRouteGroup("/health")).toBe("web");
  });
});
