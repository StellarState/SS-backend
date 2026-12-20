import type { NotificationJobStore } from "../lib/notification-job-store";
import type { JobQueueFamily, MetricsRegistry } from "../observability/metrics";
import type { AppLogger } from "../observability/logger";
import { logger as defaultLogger } from "../observability/logger";
import type { WorkerHealthRegistry } from "../observability/worker-health";

export const QUEUE_METRICS_REPORTER_WORKER_NAME = "queue-metrics-reporter";
/** Runs every 60s; a successful run older than this is stale (#1010). */
export const QUEUE_METRICS_REPORTER_STALE_AFTER_SECONDS = 300;

/**
 * Pushes a persisted job store's current queue depth and oldest-pending age
 * into the metrics registry (#1011). Pure apart from the registry write, so
 * the counts/age math is directly testable without a scheduler.
 */
export async function reportNotificationQueueMetrics(
  store: NotificationJobStore,
  metrics: MetricsRegistry,
  now: Date = new Date(),
  family: JobQueueFamily = "notification"
): Promise<void> {
  const stats = await store.getQueueStats(now);
  metrics.setJobQueueDepth(family, "pending", stats.pending);
  metrics.setJobQueueDepth(family, "processing", stats.processing);
  metrics.setJobQueueDepth(family, "dead", stats.dead);
  metrics.setJobQueueOldestPendingAgeSeconds(family, stats.oldestPendingAgeSeconds ?? 0);
}

export function scheduleNotificationQueueMetricsJob(
  store: NotificationJobStore,
  metrics: MetricsRegistry,
  options: { intervalMs?: number; logger?: AppLogger; workerHealth?: WorkerHealthRegistry } = {}
): { stop: () => void } {
  const intervalMs = options.intervalMs ?? 60_000;
  const log = options.logger ?? defaultLogger;
  options.workerHealth?.register(
    QUEUE_METRICS_REPORTER_WORKER_NAME,
    QUEUE_METRICS_REPORTER_STALE_AFTER_SECONDS
  );

  const interval = setInterval(() => {
    options.workerHealth?.recordRunning(QUEUE_METRICS_REPORTER_WORKER_NAME);
    reportNotificationQueueMetrics(store, metrics)
      .then(() => {
        options.workerHealth?.recordSuccess(QUEUE_METRICS_REPORTER_WORKER_NAME);
      })
      .catch((error) => {
        options.workerHealth?.recordError(QUEUE_METRICS_REPORTER_WORKER_NAME, error);
        log.error("Failed to report notification queue metrics", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }, intervalMs);
  interval.unref?.();

  return {
    stop: () => clearInterval(interval),
  };
}
