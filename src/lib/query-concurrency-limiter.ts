interface QueuedTask<T> {
  task: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timeout?: ReturnType<typeof setTimeout>;
}

/**
 * Limits active analytics queries across all service instances in this process.
 * The queue is capped and a queued task is removed if it waits longer than the
 * configured timeout; active tasks release their slot on either success or error.
 */
export class QueryConcurrencyLimiter {
  private active = 0;
  private readonly queue: Array<QueuedTask<unknown>> = [];

  constructor(
    readonly concurrency: number,
    readonly maxPending: number,
    readonly queueTimeoutMs: number,
  ) {
    if (
      !Number.isSafeInteger(concurrency) ||
      concurrency <= 0 ||
      !Number.isSafeInteger(maxPending) ||
      maxPending < 0 ||
      !Number.isSafeInteger(queueTimeoutMs) ||
      queueTimeoutMs <= 0
    ) {
      throw new Error("Invalid query concurrency limiter configuration");
    }
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const queuedTask: QueuedTask<T> = { task, resolve, reject };
      if (this.active < this.concurrency) {
        this.start(queuedTask);
        return;
      }

      if (this.queue.length >= this.maxPending) {
        reject(new Error("Analytics query queue is full"));
        return;
      }

      queuedTask.timeout = setTimeout(() => {
        const index = this.queue.indexOf(queuedTask as QueuedTask<unknown>);
        if (index === -1) return;
        this.queue.splice(index, 1);
        reject(new Error("Analytics query timed out while waiting for an available slot"));
      }, this.queueTimeoutMs);
      this.queue.push(queuedTask as QueuedTask<unknown>);
    });
  }

  private start<T>(queuedTask: QueuedTask<T>): void {
    if (queuedTask.timeout) clearTimeout(queuedTask.timeout);
    this.active++;
    void Promise.resolve()
      .then(queuedTask.task)
      .then(
        (value) => queuedTask.resolve(value),
        (error: unknown) =>
          queuedTask.reject(error instanceof Error ? error : new Error(String(error))),
      )
      .then(() => {
        this.active--;
        this.startNext();
      });
  }

  private startNext(): void {
    const queuedTask = this.queue.shift();
    if (queuedTask) this.start(queuedTask);
  }
}

/** Leave most of the 20-connection application pool available to other work. */
export const ISSUER_ANALYTICS_QUERY_CONCURRENCY = 4;
export const ISSUER_ANALYTICS_QUERY_MAX_PENDING = 100;
export const ISSUER_ANALYTICS_QUERY_QUEUE_TIMEOUT_MS = 10_000;

export const issuerAnalyticsQueryLimiter = new QueryConcurrencyLimiter(
  ISSUER_ANALYTICS_QUERY_CONCURRENCY,
  ISSUER_ANALYTICS_QUERY_MAX_PENDING,
  ISSUER_ANALYTICS_QUERY_QUEUE_TIMEOUT_MS,
);
