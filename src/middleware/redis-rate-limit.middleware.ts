import type { Request, Response, NextFunction, RequestHandler } from "express";
import type { Redis } from "ioredis";
import { checkSlidingWindow } from "../lib/redis-sliding-window";
import type { AppLogger } from "../observability/logger";
import { logger as defaultLogger } from "../observability/logger";
import type { AuthenticatedRequest } from "../types/auth";
import { isValidStellarPublicKey } from "../utils/stellar-address.utils";

export interface RateLimitThreshold {
  windowMs: number;
  maxRequests: number;
}

export interface RedisRateLimiterOptions {
  endpoint: string;
  ipLimit?: RateLimitThreshold;
  walletLimit?: RateLimitThreshold;
  getWalletAddress?: (req: Request) => string | null | undefined;
  client?: Redis;
  logger?: AppLogger;
  enabled?: boolean;
}

export function getClientIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.ip || req.socket.remoteAddress || "127.0.0.1";
}

export function extractWalletAddress(req: Request): string | null {
  const authReq = req as AuthenticatedRequest;
  const user = authReq.user as (typeof authReq.user & { publicKey?: unknown }) | undefined;

  if (user) {
    return resolveWalletAliases([user.stellarAddress, user.publicKey]);
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  return resolveWalletAliases([
    body.publicKey,
    body.walletAddress,
    body.investorWallet,
    body.wallet,
    req.query.publicKey,
    req.query.walletAddress,
    req.query.investorWallet,
    req.query.wallet,
  ]);
}

function canonicalizeWalletAddress(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;

  const canonical = value.trim().toUpperCase();
  return isValidStellarPublicKey(canonical) ? canonical : null;
}

function resolveWalletAliases(values: unknown[]): string | null {
  const aliases = values.filter((value) => value !== undefined && value !== null && value !== "");
  if (aliases.length === 0) return null;

  const canonicalAddresses: string[] = [];
  for (const alias of aliases) {
    const canonical = canonicalizeWalletAddress(alias);
    if (!canonical) return null;
    canonicalAddresses.push(canonical);
  }

  const canonical = canonicalAddresses[0];
  if (!canonical) return null;
  return canonicalAddresses.every((address) => address === canonical) ? canonical : null;
}

function setRateLimitHeaders(
  res: Response,
  threshold: RateLimitThreshold,
  retryAfterSeconds: number
): void {
  const windowSeconds = Math.ceil(threshold.windowMs / 1000);
  res.setHeader("RateLimit-Limit", String(threshold.maxRequests));
  res.setHeader("RateLimit-Remaining", "0");
  res.setHeader("RateLimit-Reset", String(retryAfterSeconds));
  res.setHeader("RateLimit-Policy", `${threshold.maxRequests};w=${windowSeconds}`);
}

export function resolveThreshold(
  endpoint: string,
  dimension: "ip" | "wallet",
  fallback: RateLimitThreshold
): RateLimitThreshold {
  const normalized = endpoint.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const envWindow = process.env[`RATE_LIMIT_${normalized}_${dimension.toUpperCase()}_WINDOW_MS`];
  const envMax = process.env[`RATE_LIMIT_${normalized}_${dimension.toUpperCase()}_MAX`];

  const windowMs =
    envWindow && !isNaN(Number(envWindow)) && Number(envWindow) > 0
      ? Number(envWindow)
      : fallback.windowMs;

  const maxRequests =
    envMax && !isNaN(Number(envMax)) && Number(envMax) > 0 ? Number(envMax) : fallback.maxRequests;

  return { windowMs, maxRequests };
}

export function createRedisRateLimiter(options: RedisRateLimiterOptions): RequestHandler {
  const log = options.logger ?? defaultLogger;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (options.enabled === false || process.env.RATE_LIMIT_ENABLED === "false") {
      next();
      return;
    }

    const defaultIpFallback: RateLimitThreshold = options.ipLimit ?? {
      windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 60000,
      maxRequests: Number(process.env.RATE_LIMIT_MAX) || 100,
    };
    const ipThreshold = resolveThreshold(options.endpoint, "ip", defaultIpFallback);

    const defaultWalletFallback: RateLimitThreshold = options.walletLimit ?? {
      windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 60000,
      maxRequests: 10,
    };
    const walletThreshold = resolveThreshold(options.endpoint, "wallet", defaultWalletFallback);

    // 1. IP rate limiting
    if (ipThreshold.maxRequests > 0) {
      const clientIp = getClientIp(req);
      const ipKey = `ratelimit:${options.endpoint}:ip:${clientIp}`;

      const ipResult = await checkSlidingWindow({
        key: ipKey,
        windowMs: ipThreshold.windowMs,
        maxRequests: ipThreshold.maxRequests,
        client: options.client,
      });

      if (!ipResult.allowed) {
        log.warn("IP rate limit exceeded", {
          endpoint: options.endpoint,
          ip: clientIp,
          retryAfter: ipResult.retryAfterSeconds,
        });

        setRateLimitHeaders(res, ipThreshold, ipResult.retryAfterSeconds);
        res.setHeader("Retry-After", String(ipResult.retryAfterSeconds));
        res.status(429).json({
          success: false,
          error: {
            code: "RATE_LIMIT_EXCEEDED",
            message: `Too many requests. Please wait ${ipResult.retryAfterSeconds} seconds before retrying.`,
          },
        });
        return;
      }
    }

    // 2. Wallet rate limiting (independent from IP)
    const walletAddress = options.getWalletAddress
      ? options.getWalletAddress(req)
      : extractWalletAddress(req);
    const wallet = canonicalizeWalletAddress(walletAddress);
    if (wallet && walletThreshold.maxRequests > 0) {
      const walletKey = `ratelimit:${options.endpoint}:wallet:${wallet}`;

      const walletResult = await checkSlidingWindow({
        key: walletKey,
        windowMs: walletThreshold.windowMs,
        maxRequests: walletThreshold.maxRequests,
        client: options.client,
      });

      if (!walletResult.allowed) {
        log.warn("Wallet rate limit exceeded", {
          endpoint: options.endpoint,
          wallet,
          retryAfter: walletResult.retryAfterSeconds,
        });

        setRateLimitHeaders(res, walletThreshold, walletResult.retryAfterSeconds);
        res.setHeader("Retry-After", String(walletResult.retryAfterSeconds));
        res.status(429).json({
          success: false,
          error: {
            code: "RATE_LIMIT_EXCEEDED",
            message: `Too many requests. Please wait ${walletResult.retryAfterSeconds} seconds before retrying.`,
          },
        });
        return;
      }
    }

    next();
  };
}

export function createAuthRateLimiter(
  subEndpoint: string,
  options?: Partial<RedisRateLimiterOptions>
): RequestHandler {
  const ipMax = Number(process.env.RATE_LIMIT_AUTH_IP_MAX) || 20;
  const ipWindow = Number(process.env.RATE_LIMIT_AUTH_IP_WINDOW_MS) || 60000;
  const walletMax = Number(process.env.RATE_LIMIT_AUTH_WALLET_MAX) || 10;
  const walletWindow = Number(process.env.RATE_LIMIT_AUTH_WALLET_WINDOW_MS) || 60000;

  return createRedisRateLimiter({
    endpoint: `auth-${subEndpoint}`,
    ipLimit: { windowMs: ipWindow, maxRequests: ipMax },
    walletLimit: { windowMs: walletWindow, maxRequests: walletMax },
    ...options,
  });
}

export function createInvestRateLimiter(
  subEndpoint: string,
  options?: Partial<RedisRateLimiterOptions>
): RequestHandler {
  const ipMax = Number(process.env.RATE_LIMIT_INVEST_IP_MAX) || 30;
  const ipWindow = Number(process.env.RATE_LIMIT_INVEST_IP_WINDOW_MS) || 60000;
  const walletMax = Number(process.env.RATE_LIMIT_INVEST_WALLET_MAX) || 10;
  const walletWindow = Number(process.env.RATE_LIMIT_INVEST_WALLET_WINDOW_MS) || 60000;

  return createRedisRateLimiter({
    endpoint: `invest-${subEndpoint}`,
    ipLimit: { windowMs: ipWindow, maxRequests: ipMax },
    walletLimit: { windowMs: walletWindow, maxRequests: walletMax },
    ...options,
  });
}

export function createInvoiceSubmitRateLimiter(
  subEndpoint: string,
  options?: Partial<RedisRateLimiterOptions>
): RequestHandler {
  const ipMax = Number(process.env.RATE_LIMIT_INVOICE_SUBMIT_IP_MAX) || 30;
  const ipWindow = Number(process.env.RATE_LIMIT_INVOICE_SUBMIT_IP_WINDOW_MS) || 60000;
  const walletMax = Number(process.env.RATE_LIMIT_INVOICE_SUBMIT_WALLET_MAX) || 10;
  const walletWindow = Number(process.env.RATE_LIMIT_INVOICE_SUBMIT_WALLET_WINDOW_MS) || 60000;

  return createRedisRateLimiter({
    endpoint: `invoice-submit-${subEndpoint}`,
    ipLimit: { windowMs: ipWindow, maxRequests: ipMax },
    walletLimit: { windowMs: walletWindow, maxRequests: walletMax },
    ...options,
  });
}
