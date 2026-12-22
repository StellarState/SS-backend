import type { NextFunction, Request, Response } from "express";
import type { AuthenticatedRequest } from "../types/auth";
import { HttpError } from "../utils/http-error";

interface WalletRateLimitEntry {
  count: number;
  windowStart: number;
}

export interface WalletRateLimitConfig {
  windowMs: number;
  maxRequests: number;
  maxEntries?: number;
}

const DEFAULT_MAX_ENTRIES = 10_000;
const stores = new Map<string, Map<string, WalletRateLimitEntry>>();
const cleanupTimers = new Set<NodeJS.Timeout>();

function getStore(name: string): Map<string, WalletRateLimitEntry> {
  let store = stores.get(name);
  if (!store) {
    store = new Map();
    stores.set(name, store);
  }
  return store;
}

function getWalletAddress(req: Request): string | null {
  const authReq = req as AuthenticatedRequest;
  const raw = authReq.user?.stellarAddress;
  if (!raw) {
    return null;
  }
  const normalized = raw.trim().toUpperCase();
  return normalized.length > 0 ? normalized : null;
}

function pruneExpired(
  store: Map<string, WalletRateLimitEntry>,
  windowMs: number,
  now: number
): void {
  for (const [key, entry] of store) {
    if (now - entry.windowStart >= windowMs) {
      store.delete(key);
    }
  }
}

export function createWalletRateLimiter(config: WalletRateLimitConfig, name: string) {
  const windowMs = Math.max(1_000, config.windowMs);
  const maxRequests = Math.max(1, config.maxRequests);
  const maxEntries = config.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const store = getStore(name);

  // Periodically clean up stale entries without keeping the event loop alive.
  const cleanupTimer = setInterval(() => {
    pruneExpired(store, windowMs, Date.now());
  }, windowMs);
  cleanupTimer.unref();
  cleanupTimers.add(cleanupTimer);

  return (req: Request, res: Response, next: NextFunction): void => {
    const wallet = getWalletAddress(req);

    if (!wallet) {
      next(new HttpError(401, "Authentication required for rate-limited endpoint."));
      return;
    }

    const now = Date.now();
    let entry = store.get(wallet);

    if (!entry || now - entry.windowStart >= windowMs) {
      if (store.size >= maxEntries) {
        pruneExpired(store, windowMs, now);
        if (store.size >= maxEntries) {
          const oldestKey = store.keys().next().value;
          if (oldestKey !== undefined) {
            store.delete(oldestKey);
          }
        }
      }

      entry = { count: 1, windowStart: now };
      store.set(wallet, entry);
    } else {
      entry.count += 1;
    }

    const resetEpochSeconds = Math.ceil((entry.windowStart + windowMs) / 1000);
    const remaining = Math.max(0, maxRequests - entry.count);

    res.setHeader("X-RateLimit-Limit", String(maxRequests));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    res.setHeader("X-RateLimit-Reset", String(resetEpochSeconds));

    if (entry.count > maxRequests) {
      const retryAfterMs = Math.max(0, entry.windowStart + windowMs - now);
      const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));

      res.setHeader("Retry-After", String(retryAfterSeconds));
      res.status(429).json({
        success: false,
        error: {
          code: "RATE_LIMIT_EXCEEDED",
          message: `Too many requests. Please wait ${retryAfterSeconds} seconds before retrying.`,
        },
      });
      return;
    }

    next();
  };
}

// For testing: clear in-memory stores and cleanup intervals.
export function resetRateLimitStores(): void {
  for (const store of stores.values()) {
    store.clear();
  }
  for (const timer of cleanupTimers) {
    clearInterval(timer);
  }
  cleanupTimers.clear();
}
