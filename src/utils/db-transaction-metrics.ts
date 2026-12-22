import { DataSource, EntityManager } from "typeorm";
import { logger } from "../observability/logger";
import {
  recordDbTransactionDuration,
  recordDbTransactionQueueWait,
} from "../observability/reliability-metrics";

/**
 * Runs `fn` inside a database transaction and records, without any investor
 * or financial identifiers:
 * - queueWaitMs: time between calling `dataSource.transaction` and the
 *   callback actually starting to run. This is a proxy for lock/connection
 *   contention — a slow operation holding a row/table lock (or the pool
 *   being saturated) shows up here as a growing wait before the callback
 *   even starts.
 * - executionMs: wall-clock time spent inside the callback itself.
 *
 * `operation` must be one of a small, fixed set of names (never an invoice,
 * investment or investor id) so the exported metric stays low-cardinality.
 *
 * To correlate a slow operation with PostgreSQL diagnostics, cross-reference
 * the logged timestamp window against `pg_stat_activity` (look for rows with
 * `wait_event_type = 'Lock'`) and `pg_locks` on the database server for the
 * same window.
 */
export async function instrumentedTransaction<T>(
  dataSource: DataSource,
  operation: string,
  fn: (manager: EntityManager) => Promise<T>
): Promise<T> {
  const calledAt = Date.now();

  return dataSource.transaction(async (manager: EntityManager) => {
    const startedAt = Date.now();
    const queueWaitMs = startedAt - calledAt;
    try {
      const value = await fn(manager);
      recordOutcome(operation, queueWaitMs, Date.now() - startedAt, "success");
      return value;
    } catch (error) {
      recordOutcome(operation, queueWaitMs, Date.now() - startedAt, "failed");
      throw error;
    }
  });
}

function recordOutcome(
  operation: string,
  queueWaitMs: number,
  executionMs: number,
  outcome: "success" | "failed"
): void {
  recordDbTransactionQueueWait(operation, queueWaitMs / 1000);
  recordDbTransactionDuration(operation, executionMs / 1000);

  const log = outcome === "success" ? logger.info.bind(logger) : logger.warn.bind(logger);
  log("Database transaction completed", {
    operation,
    queue_wait_ms: queueWaitMs,
    execution_ms: executionMs,
    outcome,
  });
}
