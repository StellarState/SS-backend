import "dotenv/config";
import "reflect-metadata";
import { DataSource } from "typeorm";
import { EnumValidationSubscriber } from "../subscribers/enum-validation.subscriber";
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

/**
 * Start monitoring the database connection pool for exhaustion warnings.
 * Logs a warn when utilisation exceeds 80% and error at 100%.
 * Each log is emitted at most once per 30 seconds.
 */
export function startPoolMonitor(
  getPool: () => { totalCount: number; idleCount: number; waitingCount: number } | null
): void {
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
  synchronize: false,
  logging: isDevelopment,
  logger: "advanced-console" as const,
  entities: [entitiesPath],
  subscribers: [EnumValidationSubscriber],
  migrations: [migrationsPath],
  migrationsTableName: "migrations",
  // Postgres refuses `ALTER TYPE ... ADD VALUE` inside a transaction block, so
  // migrations that change enums opt out by setting `transaction = false`.
  // TypeORM rejects such overrides under the default "all" mode, which wraps
  // the entire run in one transaction; "each" honours the per-migration flag.
  migrationsTransactionMode: "each" as const,
  // Run explicitly through ensureDatabaseReady so preflight checks precede migrations.
  migrationsRun: false,
};

export const dataSource = new DataSource({
  ...baseConfig,
  type: "postgres",
  url: process.env.DATABASE_URL,
  extra: {
    max: POOL_MAX,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 2000,
  },
});

/**
 * Builds a DataSource for applying/inspecting migrations under a distinct,
 * least-privilege-separated identity (issue #1006): the running API only
 * ever needs `dataSource` above (DATABASE_URL, a role that can read/write
 * rows but not alter schema); CI/CD uses this one (MIGRATION_DATABASE_URL,
 * a role that owns the schema) to apply migrations, and never starts the
 * API with it. See docs/DATABASE_PRIVILEGE_SEPARATION.md for the required
 * grants on each role.
 *
 * A single small connection pool is enough here: this DataSource is only
 * ever used for one-off CLI migration commands, never under sustained load.
 */
export function createMigrationDataSource(url: string): DataSource {
  return new DataSource({
    ...baseConfig,
    type: "postgres",
    url,
    extra: {
      max: 2,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5_000,
    },
  });
}

// Start pool monitor for postgres connections
if (process.env.NODE_ENV !== "test") {
  startPoolMonitor(() => {
    try {
      // TypeORM exposes the underlying pg pool via driver.master/slave
      const pool = (
        dataSource.driver as unknown as {
          master?: { totalCount: number; idleCount: number; waitingCount: number };
        }
      )?.master;
      if (pool && typeof pool.totalCount === "number") {
        return {
          totalCount: pool.totalCount,
          idleCount: pool.idleCount,
          waitingCount: pool.waitingCount,
        };
      }
    } catch {
      // Ignore — pool not yet initialised
    }
    return null;
  });
}

export default dataSource;
