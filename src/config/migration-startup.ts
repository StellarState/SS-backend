import type { DataSource } from "typeorm";
import { logger } from "../observability/logger";
import { runPreflight } from "./migration-preflight";
import { connectWithBoundedRetry, type ConnectionRetryOptions } from "./connection-retry";

/** Postgres SQLSTATE for insufficient_privilege. */
const INSUFFICIENT_PRIVILEGE_SQLSTATE = "42501";

export interface EnsureDatabaseReadyOptions {
  retry?: ConnectionRetryOptions;
  /**
   * When true, applies pending migrations itself using whichever
   * DataSource was passed in. Defaults to false: the running API should
   * not need schema-altering privileges (issue #1006) — apply migrations
   * as a separate deploy step (`npm run db:migrate`, which uses
   * MIGRATION_DATABASE_URL) before starting this process. Only CLI/CI
   * migration tooling should opt into true, and only when it was given a
   * DataSource built via createMigrationDataSource.
   */
  allowAutoMigrate?: boolean;
}

export async function ensureDatabaseReady(
  dataSource: DataSource,
  options?: EnsureDatabaseReadyOptions
): Promise<void> {
  if (!dataSource.isInitialized) {
    await connectWithBoundedRetry(
      () => dataSource.initialize().then(() => undefined),
      options?.retry
    );
  }

  if (dataSource.options.synchronize) {
    return;
  }

  const preflight = await runPreflight(dataSource);
  if (!preflight.ok) {
    const failures = preflight.checks.filter((check) => !check.ok).map((check) => check.message);
    logger.error("Migration preflight failed; refusing to start", { failures });
    throw new Error(`Migration preflight failed:\n - ${failures.join("\n - ")}`);
  }

  if (preflight.pending.length === 0) {
    return;
  }

  if (!options?.allowAutoMigrate) {
    logger.error("Pending migrations detected; refusing to auto-migrate from the API process", {
      pending: preflight.pending,
    });
    throw new Error(
      `Pending migrations detected: ${preflight.pending.join(", ")}. This process does not apply migrations ` +
        `itself — run \`npm run db:migrate\` (using a separately-privileged migration role) before starting ` +
        `the API. See docs/DATABASE_PRIVILEGE_SEPARATION.md.`
    );
  }

  try {
    const applied = await dataSource.runMigrations();
    logger.info("Migrations applied", {
      count: applied.length,
      names: applied.map((migration) => migration.name),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: string } | undefined)?.code;

    if (code === INSUFFICIENT_PRIVILEGE_SQLSTATE) {
      logger.error("Migration run failed: insufficient privilege", { error: reason });
      throw new Error(
        `Migration run failed: insufficient privilege (${INSUFFICIENT_PRIVILEGE_SQLSTATE}). The DataSource used ` +
          `to run migrations lacks schema-altering grants — use the migration role (MIGRATION_DATABASE_URL), not ` +
          `the runtime API role. See docs/DATABASE_PRIVILEGE_SEPARATION.md.`
      );
    }

    logger.error("Migration run failed; refusing to start", { error: reason });
    throw new Error(`Migration run failed: ${reason}`);
  }
}
