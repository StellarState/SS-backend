import { QueryFailedError } from "typeorm";
import { logger } from "../observability/logger";
import { recordReliabilityMetric } from "../observability/reliability-metrics";

/** Postgres SQLSTATEs safe to retry: the transaction made no visible change. */
const RETRYABLE_SQLSTATES = new Set([
  "40001", // serialization_failure
  "40P01", // deadlock_detected
]);

function retryableSqlState(error: unknown): string | undefined {
  if (!(error instanceof QueryFailedError)) return undefined;
  const code = (error.driverError as { code?: string } | undefined)?.code;
  return code && RETRYABLE_SQLSTATES.has(code) ? code : undefined;
}

export interface TransientRetryOptions {
  /** Additional attempts after the first; default 1 (so at most 2 attempts total). */
  maxRetries?: number;
  /** Delay before the first retry, in ms; doubles on each subsequent retry. */
  baseDelayMs?: number;
  /** Identifies the call site in logs/metrics; never an entity id. */
  operation: string;
}

/**
 * Runs `fn` and retries it, with bounded exponential backoff, only when it
 * fails with a Postgres serialization_failure (40001) or deadlock_detected
 * (40P01) — both mean the database rolled the transaction back cleanly, so
 * nothing it did is visible and retrying cannot duplicate a side effect.
 *
 * Only wrap call sites that are entirely self-contained database writes:
 * any external call (Stellar submission, a payment provider, a webhook)
 * must happen outside `fn`, since replaying an already-visible side effect
 * is exactly what this helper must never cause.
 *
 * Every other error — including any non-retryable database error — fails
 * immediately on the first attempt and is rethrown unchanged.
 */
export async function withTransientRetry<T>(
  fn: () => Promise<T>,
  options: TransientRetryOptions
): Promise<T> {
  const maxRetries = options.maxRetries ?? 1;
  const baseDelayMs = options.baseDelayMs ?? 50;

  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      const sqlState = retryableSqlState(error);
      if (!sqlState || attempt >= maxRetries) {
        throw error;
      }

      attempt += 1;
      recordReliabilityMetric(`db_transient_retry_${options.operation}`);
      logger.warn("Retrying transaction after a transient database error", {
        operation: options.operation,
        sql_state: sqlState,
        attempt,
        max_retries: maxRetries,
      });
      await delay(baseDelayMs * 2 ** (attempt - 1));
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
