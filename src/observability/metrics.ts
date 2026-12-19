const HTTP_DURATION_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

interface RequestMetricLabels {
  method: string;
  route: string;
  statusClass: string;
}

interface HistogramMetric {
  labels: RequestMetricLabels;
  bucketCounts: number[];
  count: number;
  sum: number;
}

interface CounterMetric {
  labels: RequestMetricLabels;
  value: number;
}

export interface PoolMetricSample {
  activeCount: number;
  idleCount: number;
  waitingCount: number;
  utilisation: number;
  max: number;
  acquireFailures: number;
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function buildLabelSet(labels: RequestMetricLabels): string {
  return `method="${escapeLabelValue(labels.method)}",route="${escapeLabelValue(
    labels.route,
  )}",status_class="${escapeLabelValue(labels.statusClass)}"`;
}

function buildMetricKey(labels: RequestMetricLabels): string {
  return `${labels.method}|${labels.route}|${labels.statusClass}`;
}

export class MetricsRegistry {
  private readonly requestCounters = new Map<string, CounterMetric>();
  private readonly requestDurationHistograms = new Map<string, HistogramMetric>();
  private poolSample: PoolMetricSample | null = null;

  /**
   * Records the latest database connection-pool snapshot. No wallet,
   * invoice, or other unbounded identifiers are accepted here by design —
   * only bounded numeric gauges.
   */
  recordPoolSample(sample: PoolMetricSample | null): void {
    this.poolSample = sample;
  }

  recordHttpRequest(input: RequestMetricLabels & { durationMs: number }): void {
    const labels: RequestMetricLabels = {
      method: input.method,
      route: input.route,
      statusClass: input.statusClass,
    };
    const key = buildMetricKey(labels);
    const requestCounter = this.requestCounters.get(key) ?? {
      labels,
      value: 0,
    };

    requestCounter.value += 1;
    this.requestCounters.set(key, requestCounter);

    const histogram = this.requestDurationHistograms.get(key) ?? {
      labels,
      bucketCounts: HTTP_DURATION_BUCKETS_MS.map(() => 0),
      count: 0,
      sum: 0,
    };

    histogram.count += 1;
    histogram.sum += input.durationMs;

    for (let index = 0; index < HTTP_DURATION_BUCKETS_MS.length; index += 1) {
      if (input.durationMs <= HTTP_DURATION_BUCKETS_MS[index]) {
        histogram.bucketCounts[index] += 1;
        break;
      }
    }

    this.requestDurationHistograms.set(key, histogram);
  }

  renderPrometheusMetrics(): string {
    const lines = [
      "# HELP stellarsettle_http_requests_total Total completed HTTP requests.",
      "# TYPE stellarsettle_http_requests_total counter",
    ];

    for (const metric of this.requestCounters.values()) {
      lines.push(
        `stellarsettle_http_requests_total{${buildLabelSet(metric.labels)}} ${metric.value}`,
      );
    }

    lines.push(
      "# HELP stellarsettle_http_request_duration_ms HTTP request duration in milliseconds.",
      "# TYPE stellarsettle_http_request_duration_ms histogram",
    );

    for (const metric of this.requestDurationHistograms.values()) {
      let cumulativeCount = 0;

      for (let index = 0; index < HTTP_DURATION_BUCKETS_MS.length; index += 1) {
        cumulativeCount += metric.bucketCounts[index];
        lines.push(
          `stellarsettle_http_request_duration_ms_bucket{${buildLabelSet(
            metric.labels,
          )},le="${HTTP_DURATION_BUCKETS_MS[index]}"} ${cumulativeCount}`,
        );
      }

      lines.push(
        `stellarsettle_http_request_duration_ms_bucket{${buildLabelSet(
          metric.labels,
        )},le="+Inf"} ${metric.count}`,
        `stellarsettle_http_request_duration_ms_sum{${buildLabelSet(metric.labels)}} ${metric.sum}`,
        `stellarsettle_http_request_duration_ms_count{${buildLabelSet(metric.labels)}} ${metric.count}`,
      );
    }

    lines.push(
      "# HELP stellarsettle_process_uptime_seconds Process uptime in seconds.",
      "# TYPE stellarsettle_process_uptime_seconds gauge",
      `stellarsettle_process_uptime_seconds ${process.uptime()}`,
    );

    if (this.poolSample) {
      lines.push(
        "# HELP stellarsettle_db_pool_active_connections Database connections currently in use.",
        "# TYPE stellarsettle_db_pool_active_connections gauge",
        `stellarsettle_db_pool_active_connections ${this.poolSample.activeCount}`,
        "# HELP stellarsettle_db_pool_idle_connections Database connections currently idle.",
        "# TYPE stellarsettle_db_pool_idle_connections gauge",
        `stellarsettle_db_pool_idle_connections ${this.poolSample.idleCount}`,
        "# HELP stellarsettle_db_pool_waiting_requests Requests currently waiting for a pooled connection.",
        "# TYPE stellarsettle_db_pool_waiting_requests gauge",
        `stellarsettle_db_pool_waiting_requests ${this.poolSample.waitingCount}`,
        "# HELP stellarsettle_db_pool_utilisation_ratio Fraction of the pool's max connections currently active (0-1). Saturation, not query latency.",
        "# TYPE stellarsettle_db_pool_utilisation_ratio gauge",
        `stellarsettle_db_pool_utilisation_ratio ${this.poolSample.utilisation}`,
        "# HELP stellarsettle_db_pool_max_connections Configured maximum pool size.",
        "# TYPE stellarsettle_db_pool_max_connections gauge",
        `stellarsettle_db_pool_max_connections ${this.poolSample.max}`,
        "# HELP stellarsettle_db_pool_acquire_failures_total Total connection-acquisition failures reported by the pool.",
        "# TYPE stellarsettle_db_pool_acquire_failures_total counter",
        `stellarsettle_db_pool_acquire_failures_total ${this.poolSample.acquireFailures}`,
      );
    }

    return `${lines.join("\n")}\n`;
  }
}

export function getMetricsContentType(): string {
  return PROMETHEUS_CONTENT_TYPE;
}
