import type { RequestHandler } from "express";
import type { HelmetOptions } from "helmet";

export type SecurityHeaderRouteGroup = "api" | "auth" | "static" | "web";
export type FrameOptions = "DENY" | "SAMEORIGIN";

export interface SecurityHeaderPolicy {
  contentSecurityPolicy: Record<string, string[] | null>;
  hsts: false | { maxAge: number; includeSubDomains: boolean };
  frameOptions: FrameOptions;
}

export type SecurityHeaderPolicies = Record<SecurityHeaderRouteGroup, SecurityHeaderPolicy>;

const PRODUCTION_HSTS_MAX_AGE_SECONDS = 31_536_000;

function createContentSecurityPolicy(isProduction: boolean): Record<string, string[] | null> {
  return {
    defaultSrc: ["'self'"],
    baseUri: ["'self'"],
    fontSrc: ["'self'", "https:", "data:"],
    formAction: ["'self'"],
    frameAncestors: ["'self'"],
    imgSrc: ["'self'", "data:"],
    objectSrc: ["'none'"],
    scriptSrc: ["'self'"],
    scriptSrcAttr: ["'none'"],
    styleSrc: ["'self'", "https:", "'unsafe-inline'"],
    upgradeInsecureRequests: isProduction ? [] : null,
  };
}

export function createSecurityHeaderPolicies(nodeEnv: string): SecurityHeaderPolicies {
  const isProduction = nodeEnv === "production";
  const contentSecurityPolicy = createContentSecurityPolicy(isProduction);
  const hsts = isProduction
    ? { maxAge: PRODUCTION_HSTS_MAX_AGE_SECONDS, includeSubDomains: true }
    : false;

  return {
    api: { contentSecurityPolicy, hsts, frameOptions: "SAMEORIGIN" },
    auth: { contentSecurityPolicy, hsts, frameOptions: "DENY" },
    static: { contentSecurityPolicy, hsts, frameOptions: "DENY" },
    web: { contentSecurityPolicy, hsts, frameOptions: "SAMEORIGIN" },
  };
}

export function validateSecurityHeaderPolicies(
  nodeEnv: string,
  policies: SecurityHeaderPolicies = createSecurityHeaderPolicies(nodeEnv)
): void {
  for (const [routeGroup, policy] of Object.entries(policies) as [
    SecurityHeaderRouteGroup,
    SecurityHeaderPolicy,
  ][]) {
    const directives = policy.contentSecurityPolicy;
    if (
      !directives.defaultSrc?.includes("'self'") ||
      !directives.objectSrc?.includes("'none'") ||
      !directives.frameAncestors?.some((source) => source === "'self'" || source === "'none'")
    ) {
      throw new Error(
        `Invalid security header policy for ${routeGroup}: required CSP directives are missing.`
      );
    }

    if (
      nodeEnv === "production" &&
      (!Array.isArray(directives.upgradeInsecureRequests) ||
        directives.upgradeInsecureRequests.length !== 0)
    ) {
      throw new Error(
        `Invalid security header policy for ${routeGroup}: production CSP upgrade is required.`
      );
    }

    if (policy.frameOptions !== "DENY" && policy.frameOptions !== "SAMEORIGIN") {
      throw new Error(`Invalid security header policy for ${routeGroup}: invalid frame policy.`);
    }

    if (
      nodeEnv === "production" &&
      (!policy.hsts ||
        policy.hsts.maxAge < PRODUCTION_HSTS_MAX_AGE_SECONDS ||
        !policy.hsts.includeSubDomains)
    ) {
      throw new Error(
        `Invalid security header policy for ${routeGroup}: production HSTS is required.`
      );
    }
  }
}

export function getHelmetOptions(policy: SecurityHeaderPolicy): HelmetOptions {
  return {
    contentSecurityPolicy: {
      directives: policy.contentSecurityPolicy,
    },
    frameguard: false,
    hsts: policy.hsts,
  };
}

export function getSecurityHeaderRouteGroup(path: string): SecurityHeaderRouteGroup {
  if (/^\/(?:api\/v\d+\/)?auth(?:\/|$)/i.test(path)) return "auth";
  if (/^\/(?:assets|static)(?:\/|$)/i.test(path)) return "static";
  if (/^\/api(?:\/|$)/i.test(path)) return "api";
  return "web";
}

export function createFramePolicyMiddleware(policies: SecurityHeaderPolicies): RequestHandler {
  return (req, res, next) => {
    const routeGroup = getSecurityHeaderRouteGroup(req.path);
    res.setHeader("X-Frame-Options", policies[routeGroup].frameOptions);
    next();
  };
}

function serializeContentSecurityPolicy(directives: Record<string, string[] | null>): string {
  return Object.entries(directives)
    .filter(([, values]) => values !== null)
    .map(([name, values]) => {
      const directive = name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
      return values?.length ? `${directive} ${values.join(" ")}` : directive;
    })
    .join("; ");
}

export function getExpectedSecurityHeaders(
  policy: SecurityHeaderPolicy
): Record<string, string | undefined> {
  return {
    "content-security-policy": serializeContentSecurityPolicy(policy.contentSecurityPolicy),
    "strict-transport-security": policy.hsts
      ? `max-age=${policy.hsts.maxAge}; includeSubDomains`
      : undefined,
    "x-frame-options": policy.frameOptions,
  };
}
