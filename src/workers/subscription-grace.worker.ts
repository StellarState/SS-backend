import { logger as defaultLogger, type AppLogger } from "../observability/logger";
import type {
  SubscriptionLifecycleService,
  SubscriptionSweepResult,
} from "../services/subscription-lifecycle.service";

export const DEFAULT_SUBSCRIPTION_GRACE_SWEEP_INTERVAL_MS = 60_000;

/** SUBSCRIPTION_GRACE_SWEEP_INTERVAL_MS, at least one second. */
export function loadSubscriptionGraceSweepIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SUBSCRIPTION_GRACE_SWEEP_INTERVAL_MS?.trim();
  if (!raw) return DEFAULT_SUBSCRIPTION_GRACE_SWEEP_INTERVAL_MS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1000) {
    throw new Error("SUBSCRIPTION_GRACE_SWEEP_INTERVAL_MS must be an integer of at least 1000.");
  }
  return value;
}

export interface SubscriptionGraceSchedulerOptions {
  intervalMs?: number;
  logger?: AppLogger;
  /** Skips sweeps while maintenance mode is on; nothing is lost, the next sweep catches up. */
  isMaintenanceMode?: () => boolean;
}

export interface SubscriptionGraceScheduler {
  stop(): void;
  /** Runs one sweep now unless one is already running (then resolves to null). */
  runOnce(tag?: "startup" | "scheduled"): Promise<SubscriptionSweepResult | null>;
}

/**
 * Drives the subscription grace lifecycle (issue #896).
 *
 * All lifecycle state lives in the database, so the scheduler holds nothing
 * that a restart could lose: the startup sweep applies every transition that
 * fell due while the process was down (grace measured from the expiry date,
 * not from the restart), and replicas running side by side cannot apply the
 * same transition twice because each one is a conditional UPDATE.
 */
export function scheduleSubscriptionGraceJob(
  lifecycle: SubscriptionLifecycleService,
  options: SubscriptionGraceSchedulerOptions = {}
): SubscriptionGraceScheduler {
  const logger = options.logger ?? defaultLogger;
  const intervalMs =
    options.intervalMs && options.intervalMs > 0
      ? options.intervalMs
      : DEFAULT_SUBSCRIPTION_GRACE_SWEEP_INTERVAL_MS;
  const isMaintenanceMode = options.isMaintenanceMode ?? (() => false);
  let running = false;
  let stopped = false;

  async function runOnce(
    tag: "startup" | "scheduled" = "scheduled"
  ): Promise<SubscriptionSweepResult | null> {
    if (stopped || running) return null;
    if (isMaintenanceMode()) {
      logger.info("SubscriptionGraceJob: Skipped during maintenance mode", { tag });
      return null;
    }
    running = true;
    try {
      return await lifecycle.sweep();
    } catch (error) {
      // Non-fatal: the next tick retries every transition that is still due.
      logger.error("SubscriptionGraceJob: Sweep failed", {
        tag,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    } finally {
      running = false;
    }
  }

  const startup = setTimeout(() => void runOnce("startup"), 0);
  const interval = setInterval(() => void runOnce("scheduled"), intervalMs);
  if (startup.unref) startup.unref();
  if (interval.unref) interval.unref();
  logger.info("SubscriptionGraceJob: Scheduled", { intervalMs });

  return {
    runOnce,
    stop: () => {
      stopped = true;
      clearTimeout(startup);
      clearInterval(interval);
      logger.info("SubscriptionGraceJob: Cancelled schedule");
    },
  };
}
