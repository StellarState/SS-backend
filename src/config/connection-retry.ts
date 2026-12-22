import { logger } from "../observability/logger";

/**
 * Bounded retry/backoff for database connection establishment (issue #1009).
 *
 * Transient failures (connection refused because the database container
 * hasn't accepted connections yet, DNS not yet resolvable, a timeout) are
 * worth a few retries during startup/recovery. Permanent failures
 * (wrong credentials, a malformed connection string, an incompatible
 * schema) will never succeed on retry and must fail fast instead of
 * masking a real misconfiguration behind repeated identical retries.
 */

export interface ConnectionRetryOptions {
  /** Maximum number of attempts, including the first. Default 5. */
  maxAttempts?: number;
  /** Base delay (ms) for exponential backoff between attempts. Default 500. */
  baseDelayMs?: number;
  /** Hard ceiling (ms) on total time spent retrying, across all attempts. Default 30_000. */
  maxTotalDurationMs?: number;
  /** Injectable for tests; defaults to a real timer-based sleep. */
  sleep?: (ms: number) => Promise<void>;
}

export class PermanentConnectionError extends Error {
  readonly cause: unknown;

  constructor(message: string, cause: unknown) {
    super(message);
    this.name = "PermanentConnectionError";
    this.cause = cause;
  }
}

export class RetriesExhaustedError extends Error {
  readonly attempts: number;
  readonly lastError: unknown;

  constructor(message: string, attempts: number, lastError: unknown) {
    super(message);
    this.name = "RetriesExhaustedError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

/** Postgres SQLSTATE codes that indicate a permanent, non-retryable failure. */
const PERMANENT_POSTGRES_SQLSTATES = new Set([
  "28P01", // invalid_password
  "28000", // invalid_authorization_specification
  "3D000", // invalid_catalog_name (database does not exist)
  "42501", // insufficient_privilege
]);

/** Node network error codes that indicate a permanent, non-retryable failure. */
const PERMANENT_NODE_ERROR_CODES = new Set([
  "ENOTFOUND", // DNS resolution failed — almost always a typo'd host, not transient
]);

/** Node/pg error codes worth retrying: the server isn't accepting connections yet. */
const TRANSIENT_ERROR_CODES = new Set(["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ECONNRESET"]);

/**
 * Classifies a connection error as transient (worth retrying) or permanent
 * (fail fast). Defaults to permanent for anything unrecognised: retrying an
 * error we don't understand risks masking a real configuration problem.
 */
export function isTransientConnectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;

  const code = (error as { code?: string }).code;
  if (code && PERMANENT_POSTGRES_SQLSTATES.has(code)) return false;
  if (code && PERMANENT_NODE_ERROR_CODES.has(code)) return false;
  if (code && TRANSIENT_ERROR_CODES.has(code)) return true;

  const message = (error as { message?: string }).message ?? "";
  if (/password authentication failed/i.test(message)) return false;
  if (/invalid connection string|invalid url/i.test(message)) return false;
  if (/the database system is starting up/i.test(message)) return true;

  return false;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `connect` with bounded exponential-backoff retry for transient
 * failures. Throws immediately (wrapped in PermanentConnectionError) on a
 * permanent failure, and throws RetriesExhaustedError once maxAttempts or
 * maxTotalDurationMs is reached without success.
 */
export async function connectWithBoundedRetry(
  connect: () => Promise<void>,
  options?: ConnectionRetryOptions,
): Promise<void> {
  const maxAttempts = options?.maxAttempts ?? 5;
  const baseDelayMs = options?.baseDelayMs ?? 500;
  const maxTotalDurationMs = options?.maxTotalDurationMs ?? 30_000;
  const sleep = options?.sleep ?? defaultSleep;

  const startedAt = Date.now();
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await connect();
      return;
    } catch (error) {
      lastError = error;

      if (!isTransientConnectionError(error)) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.error("Database connection failed permanently; not retrying", { reason, attempt });
        throw new PermanentConnectionError(
          `Database connection failed permanently on attempt ${attempt}: ${reason}`,
          error,
        );
      }

      const elapsed = Date.now() - startedAt;
      const reason = error instanceof Error ? error.message : String(error);

      if (attempt >= maxAttempts || elapsed >= maxTotalDurationMs) {
        logger.error("Database connection retries exhausted", {
          reason,
          attempt,
          elapsedMs: elapsed,
        });
        break;
      }

      const delayMs = Math.min(baseDelayMs * 2 ** (attempt - 1), maxTotalDurationMs - elapsed);
      logger.warn("Transient database connection failure; retrying", {
        reason,
        attempt,
        nextRetryInMs: delayMs,
      });
      await sleep(delayMs);
    }
  }

  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  throw new RetriesExhaustedError(
    `Database connection retries exhausted after ${maxAttempts} attempt(s): ${reason}`,
    maxAttempts,
    lastError,
  );
}
