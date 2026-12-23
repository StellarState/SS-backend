import type { KeyMergeProposalService } from "../services/key-merge-proposal.service";
import { logger as defaultLogger, type AppLogger } from "../observability/logger";
import { logKeyMergeExpirySweep } from "../lib/key-merge-expiry-log";

type IntervalHandle = ReturnType<typeof setInterval>;

export interface KeyMergeExpiryWorkerConfig {
  /** Whether the worker is active. When false, start() is a no-op. */
  enabled: boolean;
  /** How often to sweep for expired proposals (ms). */
  intervalMs: number;
  /** Maximum proposals processed per sweep. */
  batchSize: number;
}

export interface KeyMergeExpiryWorkerDependencies {
  service: KeyMergeProposalService;
  config: KeyMergeExpiryWorkerConfig;
  isMaintenanceMode?: () => boolean;
  logger?: AppLogger;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
}

export interface ExpiryTickResult {
  expired: number;
  skipped: number;
  errored: number;
  durationMs: number;
}

/**
 * Periodic worker that expires pending key merge proposals whose deadline has
 * passed (issue #903).
 *
 * On each tick it asks the service to expire up to `batchSize` proposals,
 * logs a sweep-level audit entry, and respects maintenance mode. The worker
 * is intentionally single-instance: start() is a no-op when already running
 * and the interval guard (`inFlight`) prevents overlapping ticks.
 *
 * Timeouts survive worker restarts because the state lives in the database —
 * restarting the process just means the next tick picks up where the last
 * one left off.
 */
export class KeyMergeExpiryWorker {
  private readonly service: KeyMergeProposalService;
  private readonly config: KeyMergeExpiryWorkerConfig;
  private readonly isMaintenanceMode: () => boolean;
  private readonly logger: AppLogger;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;

  private handle: IntervalHandle | null = null;
  private inFlight = false;

  constructor(deps: KeyMergeExpiryWorkerDependencies) {
    this.service = deps.service;
    this.config = deps.config;
    this.isMaintenanceMode = deps.isMaintenanceMode ?? (() => false);
    this.logger = deps.logger ?? defaultLogger;
    this.setIntervalFn = deps.setIntervalFn ?? setInterval;
    this.clearIntervalFn = deps.clearIntervalFn ?? clearInterval;
  }

  start(): void {
    if (!this.config.enabled) {
      this.logger.info("Key merge expiry worker is disabled; not starting.");
      return;
    }
    if (this.handle !== null) {
      this.logger.warn("Key merge expiry worker already running.");
      return;
    }
    this.handle = this.setIntervalFn(() => {
      void this.safeTick();
    }, this.config.intervalMs);

    // Allow the Node process to exit even if the interval is still registered.
    if (typeof (this.handle as NodeJS.Timeout).unref === "function") {
      (this.handle as NodeJS.Timeout).unref();
    }

    this.logger.info("Key merge expiry worker started.", {
      interval_ms: this.config.intervalMs,
      batch_size: this.config.batchSize,
    });
  }

  stop(): void {
    if (this.handle !== null) {
      this.clearIntervalFn(this.handle);
      this.handle = null;
      this.logger.info("Key merge expiry worker stopped.");
    }
  }

  /**
   * Run one sweep immediately. Public so integration tests can drive the
   * worker without waiting for a timer tick.
   */
  async tick(): Promise<ExpiryTickResult> {
    const startedAt = Date.now();

    if (this.isMaintenanceMode()) {
      this.logger.info("Key merge expiry worker skipping tick — maintenance mode active.");
      return { expired: 0, skipped: 0, errored: 0, durationMs: 0 };
    }

    const { expired, skipped, errored } = await this.service.expireProposals({
      batchSize: this.config.batchSize,
    });

    const durationMs = Date.now() - startedAt;

    logKeyMergeExpirySweep(this.logger, {
      batchSize: this.config.batchSize,
      expired,
      skipped,
      errors: errored,
      durationMs,
    });

    return { expired, skipped, errored, durationMs };
  }

  private async safeTick(): Promise<void> {
    if (this.inFlight) {
      this.logger.info("Key merge expiry worker tick already in flight; skipping.");
      return;
    }
    this.inFlight = true;
    try {
      await this.tick();
    } catch (err) {
      this.logger.error("Key merge expiry worker tick threw unexpectedly.", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.inFlight = false;
    }
  }
}

export function createKeyMergeExpiryWorker(
  deps: KeyMergeExpiryWorkerDependencies
): KeyMergeExpiryWorker {
  return new KeyMergeExpiryWorker(deps);
}
