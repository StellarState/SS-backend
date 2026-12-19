import "dotenv/config";
import "reflect-metadata";
import { DataSource } from "typeorm";
import { logger } from "../observability/logger";

const isProduction = process.env.NODE_ENV === "production";
const isDevelopment = process.env.NODE_ENV === "development";
const migrationsPath = isProduction ? "dist/migrations/*.js" : "src/migrations/*.ts";
const entitiesPath = isProduction ? "dist/models/**/*.js" : "src/models/**/*.ts";

const POOL_MAX = 20;
const POOL_WARN_THRESHOLD = 0.8; // 80%
const POOL_LOG_COOLDOWN_MS = 30_000; // 30 seconds

let lastPoolWarnLog = 0;
let lastPoolErrorLog = 0;

export interface PoolSnapshot {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  activeCount: number;
  utilisation: number;
  max: number;
  acquireFailures: number;
}

let poolAcquireFailures = 0;
let poolErrorListenerAttached = false;

interface RawPgPool {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
}

function getRawPool(): RawPgPool | null {
  try {
    // TypeORM exposes the underlying pg pool via driver.master/slave
    const pool = (dataSource.driver as unknown as { master?: RawPgPool })?.master;
    if (pool && typeof pool.totalCount === "number") {
      return pool;
    }
  } catch {
    // Ignore — pool not yet initialised
  }
  return null;
}

/**
 * Returns a point-in-time snapshot of the database connection pool for
 * observability purposes. Distinguishes pool saturation (connections in use
 * vs. the configured max) from query latency, which is tracked separately.
 * Returns null when the pool is not yet initialised (e.g. sqlite in dev,
 * or before the first connection).
 */
export function getPoolSnapshot(): PoolSnapshot | null {
  const pool = getRawPool();
  if (!pool) return null;

  if (!poolErrorListenerAttached && typeof pool.on === "function") {
    poolErrorListenerAttached = true;
    pool.on("error", () => {
      poolAcquireFailures += 1;
    });
  }

  const activeCount = pool.totalCount - pool.idleCount;

  return {
    totalCount: pool.totalCount,
    idleCount: pool.idleCount,
    waitingCount: pool.waitingCount,
    activeCount,
    utilisation: POOL_MAX > 0 ? activeCount / POOL_MAX : 0,
    max: POOL_MAX,
    acquireFailures: poolAcquireFailures,
  };
}

/**
 * Start monitoring the database connection pool for exhaustion warnings.
 * Logs a warn when utilisation exceeds 80% and error at 100%.
 * Each log is emitted at most once per 30 seconds.
 */
export function startPoolMonitor(getPool: () => { totalCount: number; idleCount: number; waitingCount: number } | null): void {
  setInterval(() => {
    const pool = getPool();
    if (!pool) return;

    const active = pool.totalCount - pool.idleCount;
    const utilisation = active / POOL_MAX;
    const now = Date.now();

    if (utilisation >= 1.0) {
      if (now - lastPoolErrorLog >= POOL_LOG_COOLDOWN_MS) {
        lastPoolErrorLog = now;
        logger.error("Database connection pool exhausted", {
          active_connections: active,
          pool_max: POOL_MAX,
          utilisation_percent: Math.round(utilisation * 100),
          detected_at: new Date().toISOString(),
        });
      }
    } else if (utilisation >= POOL_WARN_THRESHOLD) {
      if (now - lastPoolWarnLog >= POOL_LOG_COOLDOWN_MS) {
        lastPoolWarnLog = now;
        logger.warn("Database connection pool near capacity", {
          active_connections: active,
          pool_max: POOL_MAX,
          utilisation_percent: Math.round(utilisation * 100),
          detected_at: new Date().toISOString(),
        });
      }
    }
  }, 5_000).unref();
}

const baseConfig = {
  synchronize: isDevelopment,
  logging: process.env.NODE_ENV === "development",
  logger: "advanced-console" as const,
  entities: [entitiesPath],
  migrations: [migrationsPath],
  migrationsTableName: "migrations",
  migrationsRun: !isDevelopment,
};

export const dataSource = isDevelopment
  ? new DataSource({
      ...baseConfig,
      type: "sqlite",
      database: "dev.db",
    })
  : new DataSource({
      ...baseConfig,
      type: "postgres",
      url: process.env.DATABASE_URL,
      extra: {
        max: POOL_MAX,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 2000,
      },
    });

// Start pool monitor for production (postgres) connections
if (!isDevelopment) {
  startPoolMonitor(getRawPool);
}

export default dataSource;
