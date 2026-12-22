import { DataSource, EntityManager, QueryFailedError } from "typeorm";
import { AppError } from "./http-error";

/** Postgres SQLSTATE raised when a statement is cancelled by statement_timeout. */
const QUERY_CANCELED_SQLSTATE = "57014";

function isStatementTimeout(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const code = (error.driverError as { code?: string } | undefined)?.code;
  return code === QUERY_CANCELED_SQLSTATE;
}

/**
 * Runs `fn` with a PostgreSQL `statement_timeout` applied only for the
 * duration of this call, so a slow read-only analytics query cannot hold a
 * connection (or anything it locks) indefinitely.
 *
 * `SET LOCAL` only takes effect inside a transaction and is automatically
 * reverted at commit/rollback, so normal transactional writes elsewhere keep
 * their existing (unbounded) statement_timeout — this never changes it for
 * any other query.
 *
 * On a timeout, throws a `503 ADMIN_ANALYTICS_TIMEOUT` `AppError` instead of
 * letting the raw Postgres error (which looks identical to other query
 * failures) propagate; any other database error is rethrown unchanged so it
 * isn't masked.
 */
export async function runWithStatementTimeout<T>(
  dataSource: DataSource,
  timeoutMs: number,
  fn: (manager: EntityManager) => Promise<T>
): Promise<T> {
  try {
    return await dataSource.transaction(async (manager: EntityManager) => {
      await manager.query("SET LOCAL statement_timeout = $1", [timeoutMs]);
      return fn(manager);
    });
  } catch (error) {
    if (isStatementTimeout(error)) {
      throw new AppError(
        503,
        `This analytics query did not complete within ${timeoutMs}ms and was cancelled.`,
        "ADMIN_ANALYTICS_TIMEOUT"
      );
    }
    throw error;
  }
}
