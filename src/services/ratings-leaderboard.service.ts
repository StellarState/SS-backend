import { TtlCache } from "../lib/ttl-cache";
import { DataSource, Repository } from "typeorm";
import { CreatorKey } from "../models/CreatorKey.model";

const LEADERBOARD_CACHE_KEY = "keys:ratings:leaderboard";
const LEADERBOARD_CACHE_TTL_SECONDS = 5 * 60; // 5 minutes

export interface LeaderboardEntry {
  rank: number;
  keyId: string;
  keyAddress: string;
  creatorWallet: string;
  name: string | null;
  description: string | null;
  imageUrl: string | null;
  averageRating: string;
  ratingCount: number;
  createdAt: Date;
}

export interface LeaderboardResult {
  data: LeaderboardEntry[];
  meta: {
    totalQualified: number;
    limit: number;
    minRatingCount: number;
    cachedAt: string;
  };
}

export interface RatingsLeaderboardServiceOptions {
  /** Default: value of LEADERBOARD_MIN_RATING_COUNT env var, fallback 5 */
  minRatingCount?: number;
  ttlSeconds?: number;
  cache?: TtlCache;
}

export class RatingsLeaderboardService {
  private readonly repo: Repository<CreatorKey>;
  private readonly cache: TtlCache;
  private readonly ttlSeconds: number;

  constructor(
    dataSource: DataSource,
    options: RatingsLeaderboardServiceOptions = {}
  ) {
    this.repo = dataSource.getRepository(CreatorKey);
    this.ttlSeconds = options.ttlSeconds ?? LEADERBOARD_CACHE_TTL_SECONDS;
    this.cache = options.cache ?? new TtlCache({ ttlSeconds: this.ttlSeconds, namespace: LEADERBOARD_CACHE_KEY });
  }

  /**
   * Returns the minimum rating count threshold.
   * Reads from LEADERBOARD_MIN_RATING_COUNT env var (default 5).
   */
  private getMinRatingCount(override?: number): number {
    if (override !== undefined) return override;
    const envVal = parseInt(process.env.LEADERBOARD_MIN_RATING_COUNT ?? "5", 10);
    return Number.isFinite(envVal) && envVal > 0 ? envVal : 5;
  }

  /**
   * Returns top N creator keys by average rating.
   * Keys below minRatingCount threshold are excluded.
   * Result is cached with a 5-minute TTL.
   */
  async getLeaderboard(
    limit = 50,
    minRatingCountOverride?: number
  ): Promise<LeaderboardResult> {
    const minRatingCount = this.getMinRatingCount(minRatingCountOverride);
    const cacheKey = `${LEADERBOARD_CACHE_KEY}:${limit}:${minRatingCount}`;

    // Attempt cache read
    const cached = await this.cache.get<string>(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached) as LeaderboardResult;
      } catch {
        // Ignore invalid cache entry and re-query
      }
    }

    // Query DB
    const [rows, totalQualified] = await this.repo
      .createQueryBuilder("k")
      .where("k.rating_count >= :minCount", { minCount: minRatingCount })
      .orderBy("k.average_rating", "DESC")
      .addOrderBy("k.rating_count", "DESC")
      .addOrderBy("k.created_at", "ASC")
      .limit(limit)
      .getManyAndCount();

    const data: LeaderboardEntry[] = rows.map((key, idx) => ({
      rank: idx + 1,
      keyId: key.id,
      keyAddress: key.keyAddress,
      creatorWallet: key.creatorWallet,
      name: key.name,
      description: key.description,
      imageUrl: key.imageUrl,
      averageRating: key.averageRating,
      ratingCount: key.ratingCount,
      createdAt: key.createdAt,
    }));

    const result: LeaderboardResult = {
      data,
      meta: {
        totalQualified,
        limit,
        minRatingCount,
        cachedAt: new Date().toISOString(),
      },
    };

    // Store in cache
    await this.cache.set(cacheKey, JSON.stringify(result), this.ttlSeconds);

    return result;
  }
}

export function createRatingsLeaderboardService(
  dataSource: DataSource,
  options: RatingsLeaderboardServiceOptions = {}
): RatingsLeaderboardService {
  return new RatingsLeaderboardService(dataSource, options);
}
