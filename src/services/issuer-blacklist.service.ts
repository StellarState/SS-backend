import { DataSource } from "typeorm";
import { defaultCacheNetwork } from "../lib/cache-key";
import { TtlCache } from "../lib/ttl-cache";
import type { StellarNetworkName } from "../types/network";

export const ISSUER_BLACKLIST_CACHE_TTL_SECONDS = 60;
export const ISSUER_BLACKLIST_CACHE_MAX_ENTRIES = 5_000;

export interface BlacklistStatus {
  isBlacklisted: boolean;
  reason: string | null;
  blacklistedAt: number | null;
}

export interface BlacklistedIssuer {
  wallet: string;
  reason: string;
  blacklistedAt: number;
}

export interface BlacklistPage {
  issuers: BlacklistedIssuer[];
  total: number;
  page: number;
  pageSize: number;
}

export interface BlacklistCacheStats {
  entries: number;
  maxEntries: number;
  ttlSeconds: number;
}

interface BlacklistStatusRow {
  is_blacklisted: boolean;
  reason: string | null;
  blacklisted_at: number | null;
}

interface BlacklistedIssuerRow {
  wallet: string;
  reason: string;
  blacklisted_at: number;
}

interface BlacklistCountRow {
  total: number | string;
}

/**
 * #685 — Issuer blacklist indexer and status REST API.
 * The cache is advisory: cache misses/outages fall through to the database,
 * while database errors propagate and are never cached as a clear status.
 */
export class IssuerBlacklistService {
  private readonly cache: TtlCache;

  constructor(private readonly dataSource: DataSource) {
    this.cache = new TtlCache({
      ttlSeconds: ISSUER_BLACKLIST_CACHE_TTL_SECONDS,
      maxEntries: ISSUER_BLACKLIST_CACHE_MAX_ENTRIES,
      namespace: "issuer-blacklist",
    });
  }

  async getBlacklistStatus(
    wallet: string,
    network: StellarNetworkName = defaultCacheNetwork()
  ): Promise<BlacklistStatus> {
    const canonicalWallet = canonicalizeWallet(wallet);
    const cacheKey = `status:${network}:${canonicalWallet}`;
    const cached = await this.cache.get<BlacklistStatus>(cacheKey, network);
    if (cached) return cached;

    const rows = (await this.dataSource.query(
      `SELECT is_blacklisted, reason, blacklisted_at
       FROM issuer_blacklist WHERE wallet = $1`,
      [canonicalWallet],
    )) as BlacklistStatusRow[];

    let status: BlacklistStatus;
    if (rows.length && rows[0].is_blacklisted) {
      status = {
        isBlacklisted: true,
        reason: rows[0].reason,
        blacklistedAt: rows[0].blacklisted_at,
      };
    } else {
      status = { isBlacklisted: false, reason: null, blacklistedAt: null };
    }

    await this.cache.set(cacheKey, status, undefined, network);
    return status;
  }

  async getBlacklistedIssuers(
    page: number = 1,
    pageSize: number = 20,
    network: StellarNetworkName = defaultCacheNetwork()
  ): Promise<BlacklistPage> {
    const cacheKey = `list:${network}:${page}:${pageSize}`;
    const cached = await this.cache.get<BlacklistPage>(cacheKey, network);
    if (cached) return cached;

    const offset = (page - 1) * pageSize;
    const [rows, countResult] = await Promise.all([
      this.dataSource.query(
        `SELECT wallet, reason, blacklisted_at
         FROM issuer_blacklist WHERE is_blacklisted = true
         ORDER BY blacklisted_at DESC LIMIT $1 OFFSET $2`,
        [pageSize, offset],
      ),
      this.dataSource.query(
        `SELECT COUNT(*) as total FROM issuer_blacklist WHERE is_blacklisted = true`,
      ),
    ]) as [BlacklistedIssuerRow[], BlacklistCountRow[]];

    const result: BlacklistPage = {
      issuers: rows.map((row) => ({
        wallet: row.wallet,
        reason: row.reason,
        blacklistedAt: row.blacklisted_at,
      })),
      total: parseInt(String(countResult[0].total), 10),
      page,
      pageSize,
    };

    await this.cache.set(cacheKey, result, undefined, network);
    return result;
  }

  /** Current bounded cache usage, suitable for health and metrics reporting. */
  getCacheStats(): BlacklistCacheStats {
    return {
      entries: this.cache.size,
      maxEntries: this.cache.maxEntries,
      ttlSeconds: this.cache.ttlSeconds,
    };
  }

  /** Invalidate cache entries for a wallet/network when a blacklist change occurs. */
  async invalidate(
    wallet: string,
    network: StellarNetworkName = defaultCacheNetwork()
  ): Promise<void> {
    const canonicalWallet = canonicalizeWallet(wallet);
    await this.cache.delete(`status:${network}:${canonicalWallet}`, network);
    this.cache.invalidatePrefix(`list:${network}:`, network);
  }
}

function canonicalizeWallet(wallet: string): string {
  return wallet.trim().toUpperCase();
}
