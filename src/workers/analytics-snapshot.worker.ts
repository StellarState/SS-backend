import { In, type DataSource } from "typeorm";
import {
  AnalyticsSnapshotService,
  type AnalyticsSnapshotDTO,
  getPreviousUtcDay,
  getUtcReportingDayBounds,
} from "../services/analytics-snapshot.service";
import { AnalyticsSnapshot } from "../models/AnalyticsSnapshot.model";
import { logger } from "../observability/logger";

const DAY_MS = 24 * 60 * 60 * 1000;
const inFlightByDate = new Map<string, Promise<AnalyticsSnapshotDTO>>();

export interface RunAnalyticsSnapshotJobOptions {
  /**
   * Reference run time (defaults to Date.now()).
   * When targetDate is not specified, targetDate is computed as the previous complete UTC day relative to this runTime.
   */
  runTime?: Date;

  /**
   * Explicit target reporting date to capture (Date or string 'YYYY-MM-DD').
   * If provided, overrides the default calculation of previous complete UTC day.
   */
  targetDate?: Date | string;

  /**
   * Number of retries on failure (default: 3).
   */
  maxRetries?: number;

  /**
   * Base delay between retries in milliseconds (default: 1000).
   */
  retryDelayMs?: number;
}

export interface CatchUpOptions {
  /**
   * Reference run time (defaults to Date.now()).
   */
  runTime?: Date;

  /**
   * Maximum number of preceding complete UTC days to inspect for missing snapshots (default: 7).
   */
  maxCatchUpDays?: number;

  /**
   * Retry attempts per missing day (default: 3).
   */
  maxRetries?: number;

  /**
   * Base delay between retries in milliseconds (default: 1000).
   */
  retryDelayMs?: number;
}

export interface ScheduleAnalyticsSnapshotJobOptions {
  /**
   * Whether to check and catch up missed snapshots upon scheduler startup (default: true).
   */
  catchUpOnStartup?: boolean;

  /**
   * Maximum number of preceding complete UTC days to inspect for missing snapshots (default: 7).
   */
  maxCatchUpDays?: number;

  /**
   * Retry attempts per execution (default: 3).
   */
  maxRetries?: number;

  /**
   * Base delay between retries in milliseconds (default: 1000).
   */
  retryDelayMs?: number;

  /** Skips scheduled runs while maintenance mode is enabled (default: never). */
  isMaintenanceMode?: () => boolean;
}

/**
 * Calculates milliseconds from reference time until the next midnight UTC.
 * Independent of the host's local timezone.
 */
export function msUntilMidnightUTC(now: Date = new Date()): number {
  const tomorrow = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
      0,
      0,
      0,
      0
    )
  );
  return Math.max(0, tomorrow.getTime() - now.getTime());
}

function computeRetryDelayMs(baseDelayMs: number, attempt: number): number {
  if (baseDelayMs <= 0) return 0;
  const exponential = baseDelayMs * 2 ** Math.max(0, attempt - 1);
  const jitter = Math.floor(Math.random() * Math.min(1000, baseDelayMs));
  return exponential + jitter;
}

function formatError(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) {
    return { message: error.message, stack: error.stack };
  }
  return { message: String(error) };
}

async function executeSnapshotWithRetries(
  dataSource: DataSource,
  reportingDate: string,
  targetDate: Date | string,
  runTime: Date,
  maxRetries: number,
  retryDelayMs: number,
  startedAt: number
): Promise<AnalyticsSnapshotDTO> {
  const service = new AnalyticsSnapshotService(dataSource);

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const snapshot = await service.captureSnapshot({
        targetDate,
        runTime,
      });

      const durationMs = Date.now() - startedAt;

      logger.info("AnalyticsSnapshotJob: Completed successfully", {
        jobRunTime: runTime.toISOString(),
        reportingDate,
        snapshotDate: snapshot.snapshotDate,
        attempt,
        durationMs,
        totalInvoices: snapshot.totalInvoices,
        dailyFundingVolume: snapshot.dailyFundingVolume,
        cumulativeFundingVolume: snapshot.cumulativeFundingVolume,
        activeInvestorCount: snapshot.activeInvestorCount,
        settlementRate: snapshot.settlementRate,
        invoicesByStatus: {
          draft: snapshot.totalInvoicesDraft,
          pending: snapshot.totalInvoicesPending,
          published: snapshot.totalInvoicesPublished,
          funded: snapshot.totalInvoicesFunded,
          settled: snapshot.totalInvoicesSettled,
          cancelled: snapshot.totalInvoicesCancelled,
          rejected: snapshot.totalInvoicesRejected,
        },
      });

      return snapshot;
    } catch (error) {
      const isLastAttempt = attempt > maxRetries;
      const errInfo = formatError(error);

      if (isLastAttempt) {
        const durationMs = Date.now() - startedAt;
        logger.error("AnalyticsSnapshotJob: Failed all retry attempts", {
          jobRunTime: runTime.toISOString(),
          reportingDate,
          attempt,
          durationMs,
          error: errInfo.message,
          stack: errInfo.stack,
        });
        throw error;
      }

      const delay = computeRetryDelayMs(retryDelayMs, attempt);
      logger.warn("AnalyticsSnapshotJob: Attempt failed, retrying...", {
        jobRunTime: runTime.toISOString(),
        reportingDate,
        attempt,
        nextAttemptDelayMs: delay,
        error: errInfo.message,
      });

      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  throw new Error("AnalyticsSnapshotJob: Exhausted retries without outcome");
}

/**
 * Runs the daily analytics snapshot job once, capturing previous complete UTC day metrics.
 * Coalesces concurrent runs for the same reporting date and retries on transient failure.
 */
export async function runAnalyticsSnapshotJob(
  dataSource: DataSource,
  options?: RunAnalyticsSnapshotJobOptions | Date
): Promise<AnalyticsSnapshotDTO> {
  const opts: RunAnalyticsSnapshotJobOptions =
    options instanceof Date ? { runTime: options } : (options ?? {});

  const startedAt = Date.now();
  const runTime = opts.runTime ?? new Date();
  const targetDate = opts.targetDate ?? getPreviousUtcDay(runTime);
  const bounds = getUtcReportingDayBounds(targetDate);
  const reportingDate = bounds.snapshotDate;
  const maxRetries = Math.max(0, opts.maxRetries ?? 3);
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? 1000);

  const existing = inFlightByDate.get(reportingDate);
  if (existing) {
    logger.debug("AnalyticsSnapshotJob: Coalescing concurrent run", {
      reportingDate,
      jobRunTime: runTime.toISOString(),
    });
    return existing;
  }

  logger.info("AnalyticsSnapshotJob: Starting", {
    jobRunTime: runTime.toISOString(),
    reportingDate,
    intervalStart: bounds.dayStart.toISOString(),
    intervalEnd: bounds.dayEnd.toISOString(),
    maxRetries,
  });

  const promise = executeSnapshotWithRetries(
    dataSource,
    reportingDate,
    targetDate,
    runTime,
    maxRetries,
    retryDelayMs,
    startedAt
  ).finally(() => {
    if (inFlightByDate.get(reportingDate) === promise) {
      inFlightByDate.delete(reportingDate);
    }
  });

  inFlightByDate.set(reportingDate, promise);
  return promise;
}

/**
 * Checks for missing daily analytics snapshots prior to current day (up to maxCatchUpDays)
 * and captures them in chronological order.
 */
export async function catchUpMissedSnapshots(
  dataSource: DataSource,
  options?: CatchUpOptions
): Promise<string[]> {
  const runTime = options?.runTime ?? new Date();
  const maxDays = Math.max(1, options?.maxCatchUpDays ?? 7);
  const snapshotRepo = dataSource.getRepository(AnalyticsSnapshot);

  const candidateDates: string[] = [];
  for (let i = 1; i <= maxDays; i++) {
    const checkDate = new Date(
      Date.UTC(
        runTime.getUTCFullYear(),
        runTime.getUTCMonth(),
        runTime.getUTCDate() - i,
        0,
        0,
        0,
        0
      )
    );
    candidateDates.push(checkDate.toISOString().slice(0, 10));
  }

  const existingRows = await snapshotRepo.find({
    where: { snapshotDate: In(candidateDates) },
    select: { snapshotDate: true },
  });
  const existingSet = new Set(existingRows.map((row) => row.snapshotDate));

  const missingDates = candidateDates
    .filter((dateKey) => !existingSet.has(dateKey))
    .sort();

  if (missingDates.length === 0) {
    logger.info("AnalyticsSnapshotJob: No missed daily snapshots found", {
      checkedDays: maxDays,
    });
    return [];
  }

  logger.warn("AnalyticsSnapshotJob: Found missed daily snapshots to catch up", {
    missingDates,
  });

  const capturedDates: string[] = [];
  for (const dateKey of missingDates) {
    try {
      await runAnalyticsSnapshotJob(dataSource, {
        targetDate: dateKey,
        runTime,
        maxRetries: options?.maxRetries,
        retryDelayMs: options?.retryDelayMs,
      });
      capturedDates.push(dateKey);
      logger.info("AnalyticsSnapshotJob: Successfully caught up missed snapshot", {
        snapshotDate: dateKey,
      });
    } catch (error) {
      const errInfo = formatError(error);
      logger.error("AnalyticsSnapshotJob: Failed to catch up missed snapshot", {
        snapshotDate: dateKey,
        error: errInfo.message,
      });
    }
  }

  return capturedDates;
}

/**
 * Schedules the analytics snapshot job to run daily at midnight UTC.
 * On startup, optionally checks and catches up any missed daily captures.
 *
 * Returns a stop function that cancels timers and drains in-flight work.
 */
export function scheduleAnalyticsSnapshotJob(
  dataSource: DataSource,
  options?: ScheduleAnalyticsSnapshotJobOptions
): { stop: () => Promise<void> } {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let activeTask: Promise<unknown> | null = null;
  const isMaintenanceMode = options?.isMaintenanceMode ?? (() => false);

  const trackTask = <T>(promise: Promise<T>): Promise<T> => {
    activeTask = promise.catch(() => undefined);
    return promise;
  };

  async function runJob(): Promise<void> {
    if (stopped) return;
    if (isMaintenanceMode()) {
      logger.info("AnalyticsSnapshotJob: Skipped during maintenance mode");
      return;
    }
    try {
      await trackTask(
        runAnalyticsSnapshotJob(dataSource, {
          maxRetries: options?.maxRetries,
          retryDelayMs: options?.retryDelayMs,
        })
      );
    } catch {
      // Errors already logged and retried inside runAnalyticsSnapshotJob
    }
  }

  if (options?.catchUpOnStartup !== false) {
    void trackTask(
      catchUpMissedSnapshots(dataSource, {
        maxCatchUpDays: options?.maxCatchUpDays,
        maxRetries: options?.maxRetries,
        retryDelayMs: options?.retryDelayMs,
      })
    ).catch((err) => {
      const errInfo = formatError(err);
      logger.error(
        "AnalyticsSnapshotJob: Startup catch-up check encountered an error",
        { error: errInfo.message }
      );
    });
  }

  const delayMs = msUntilMidnightUTC();
  logger.info("AnalyticsSnapshotJob: Scheduled", {
    firstRunInMs: delayMs,
    firstRunAt: new Date(Date.now() + delayMs).toISOString(),
  });

  timeout = setTimeout(() => {
    if (stopped) return;
    void runJob();
    interval = setInterval(() => {
      if (!stopped) void runJob();
    }, DAY_MS);
    if (typeof interval.unref === "function") interval.unref();
  }, delayMs);

  if (typeof timeout.unref === "function") timeout.unref();

  return {
    async stop() {
      stopped = true;
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
      if (activeTask) {
        await activeTask;
      }
      logger.info("AnalyticsSnapshotJob: Scheduler stopped");
    },
  };
}