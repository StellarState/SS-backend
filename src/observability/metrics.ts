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
    labels.route
  )}",status_class="${escapeLabelValue(labels.statusClass)}"`;
}

function buildMetricKey(labels: RequestMetricLabels): string {
  return `${labels.method}|${labels.route}|${labels.statusClass}`;
}

const SETTLEMENT_LATENCY_BUCKETS_SECONDS = [
  1, 5, 15, 30, 60, 120, 300, 600, 1800, 3600, 7200, 21600, 86400,
];

const DB_TRANSACTION_BUCKETS_SECONDS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

export type SettlementStage = "pending" | "in_progress";
export type SettlementOutcome = "completed" | "failed";

const SETTLEMENT_STAGES: SettlementStage[] = ["pending", "in_progress"];
const SETTLEMENT_OUTCOMES: SettlementOutcome[] = ["completed", "failed"];

interface _SecretRotationMetric {
  secretName: string;
  sourceClass: string;
  secretClass: string;
  ageDays: number | null;
  state: "current" | "stale" | "unknown";
}

class SecondsHistogram {
  private readonly bucketCounts: number[];
  private count = 0;
  private sum = 0;

  constructor(private readonly buckets: number[] = SETTLEMENT_LATENCY_BUCKETS_SECONDS) {
    this.bucketCounts = buckets.map(() => 0);
  }

  observe(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    this.count += 1;
    this.sum += seconds;
    const index = this.buckets.findIndex((bound) => seconds <= bound);
    if (index >= 0) this.bucketCounts[index] += 1;
  }

  render(name: string, help: string, extraLabels = ""): string[] {
    const labelSuffix = extraLabels ? `{${extraLabels}}` : "";
    const lines = extraLabels ? [] : [`# HELP ${name} ${help}`, `# TYPE ${name} histogram`];
    let cumulative = 0;
    this.buckets.forEach((bound, index) => {
      cumulative += this.bucketCounts[index];
      const combinedLabels = extraLabels ? `${extraLabels},le="${bound}"` : `le="${bound}"`;
      lines.push(`${name}_bucket{${combinedLabels}} ${cumulative}`);
    });
    const infLabels = extraLabels ? `${extraLabels},le="+Inf"` : 'le="+Inf"';
    lines.push(
      `${name}_bucket{${infLabels}} ${this.count}`,
      `${name}_sum${labelSuffix} ${this.sum}`,
      `${name}_count${labelSuffix} ${this.count}`
    );
    return lines;
  }
}

/** Persisted job families with queue depth/age metrics (#1011). Bounded, fixed set — never a job or user id. */
export type JobQueueFamily = "notification";
export type JobQueueState = "pending" | "processing" | "dead";
const JOB_QUEUE_FAMILIES: JobQueueFamily[] = ["notification"];
const JOB_QUEUE_STATES: JobQueueState[] = ["pending", "processing", "dead"];

export class MetricsRegistry {
  private depthSnapshotLagSeconds = 0;
  private secretRotationStatuses: SecretRotationMetric[] = [];
  private readonly jobQueueDepth = new Map<string, number>();
  private readonly jobQueueOldestPendingAgeSeconds = new Map<JobQueueFamily, number>();

  /** Current count of jobs in `state` for `family` (#1011). */
  setJobQueueDepth(family: JobQueueFamily, state: JobQueueState, count: number): void {
    this.jobQueueDepth.set(`${family}|${state}`, Number.isFinite(count) ? Math.max(0, count) : 0);
  }

  /** Age in seconds of the oldest job still waiting to run, or 0 when none is pending. */
  setJobQueueOldestPendingAgeSeconds(family: JobQueueFamily, seconds: number): void {
    this.jobQueueOldestPendingAgeSeconds.set(
      family,
      Number.isFinite(seconds) ? Math.max(0, seconds) : 0
    );
  }

  setDepthSnapshotLagSeconds(seconds: number): void {
    this.depthSnapshotLagSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  }

  setSecretRotationStatuses(statuses: SecretRotationMetric[]): void {
    this.secretRotationStatuses = statuses.map((status) => ({ ...status }));
  }
  private readonly requestCounters = new Map<string, CounterMetric>();
  private readonly requestDurationHistograms = new Map<string, HistogramMetric>();
  private readonly customCounters = new Map<string, number>();
  private readonly settlementStageCounts = new Map<SettlementStage, number>();
  private readonly settlementOutcomeCounts = new Map<SettlementOutcome, number>();
  private settlementRetryCount = 0;
  private settlementOldestPendingAgeSeconds = 0;
  private readonly settlementQueueLatency = new SecondsHistogram();
  private readonly dbTransactionDurationByOperation = new Map<string, SecondsHistogram>();
  private readonly dbTransactionQueueWaitByOperation = new Map<string, SecondsHistogram>();

  /**
   * `operation` must come from a small fixed set of names chosen by the
   * caller (never an invoice/investment/investor id) to keep this metric's
   * cardinality bounded.
   */
  observeDbTransactionDuration(operation: string, seconds: number): void {
    const histogram =
      this.dbTransactionDurationByOperation.get(operation) ??
      new SecondsHistogram(DB_TRANSACTION_BUCKETS_SECONDS);
    histogram.observe(seconds);
    this.dbTransactionDurationByOperation.set(operation, histogram);
  }

  observeDbTransactionQueueWait(operation: string, seconds: number): void {
    const histogram =
      this.dbTransactionQueueWaitByOperation.get(operation) ??
      new SecondsHistogram(DB_TRANSACTION_BUCKETS_SECONDS);
    histogram.observe(seconds);
    this.dbTransactionQueueWaitByOperation.set(operation, histogram);
  }

  adjustSettlementStageCount(stage: SettlementStage, delta: number): void {
    const next = Math.max(0, (this.settlementStageCounts.get(stage) ?? 0) + delta);
    this.settlementStageCounts.set(stage, next);
  }

  setSettlementStageCount(stage: SettlementStage, count: number): void {
    this.settlementStageCounts.set(stage, Math.max(0, count));
  }

  setSettlementOldestPendingAgeSeconds(seconds: number): void {
    this.settlementOldestPendingAgeSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  }

  incrementSettlementOutcome(outcome: SettlementOutcome): void {
    this.settlementOutcomeCounts.set(outcome, (this.settlementOutcomeCounts.get(outcome) ?? 0) + 1);
  }

  incrementSettlementRetry(): void {
    this.settlementRetryCount += 1;
  }

  observeSettlementQueueLatency(seconds: number): void {
    this.settlementQueueLatency.observe(seconds);
  }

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
      "# HELP stellarsettle_secondary_depth_snapshot_lag_seconds Seconds of observed depth snapshot lag.",
      "# TYPE stellarsettle_secondary_depth_snapshot_lag_seconds gauge",
      `stellarsettle_secondary_depth_snapshot_lag_seconds ${this.depthSnapshotLagSeconds}`,
      "# HELP stellarsettle_http_requests_total Total completed HTTP requests.",
      "# TYPE stellarsettle_http_requests_total counter",
    ];

    for (const metric of this.requestCounters.values()) {
      lines.push(
        `stellarsettle_http_requests_total{${buildLabelSet(metric.labels)}} ${metric.value}`
      );
    }

    lines.push(
      "# HELP stellarsettle_http_request_duration_ms HTTP request duration in milliseconds.",
      "# TYPE stellarsettle_http_request_duration_ms histogram"
    );

    for (const metric of this.requestDurationHistograms.values()) {
      let cumulativeCount = 0;

      for (let index = 0; index < HTTP_DURATION_BUCKETS_MS.length; index += 1) {
        cumulativeCount += metric.bucketCounts[index];
        lines.push(
          `stellarsettle_http_request_duration_ms_bucket{${buildLabelSet(
            metric.labels
          )},le="${HTTP_DURATION_BUCKETS_MS[index]}"} ${cumulativeCount}`
        );
      }

      lines.push(
        `stellarsettle_http_request_duration_ms_bucket{${buildLabelSet(
          metric.labels
        )},le="+Inf"} ${metric.count}`,
        `stellarsettle_http_request_duration_ms_sum{${buildLabelSet(metric.labels)}} ${metric.sum}`,
        `stellarsettle_http_request_duration_ms_count{${buildLabelSet(metric.labels)}} ${metric.count}`
      );
    }

    for (const [key, value] of this.customCounters.entries()) {
      lines.push(
        `# HELP ${key}_total Custom counter.`,
        `# TYPE ${key}_total counter`,
        `${key}_total ${value}`
      );
    }

    lines.push(...this.renderSettlementMetrics());
    lines.push(...this.renderDbTransactionMetrics());
    lines.push(...this.renderJobQueueMetrics());
    lines.push(...this.renderSecretRotationMetrics());

    lines.push(
      "# HELP stellarsettle_process_uptime_seconds Process uptime in seconds.",
      "# TYPE stellarsettle_process_uptime_seconds gauge",
      `stellarsettle_process_uptime_seconds ${process.uptime()}`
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
        `stellarsettle_db_pool_acquire_failures_total ${this.poolSample.acquireFailures}`
      );
    }

    return `${lines.join("\n")}\n`;
  }

  addCounter(name: string, count: number): void {
    if (!Number.isFinite(count) || count < 0) return;
    this.customCounters.set(name, (this.customCounters.get(name) ?? 0) + count);
  }

  increment(name: string, labels?: Record<string, string>): void {
    const key = labels
      ? `${name}{${Object.entries(labels)
          .map(([k, v]) => `${k}="${v}"`)
          .join(",")}}`
      : name;
    const current = this.customCounters.get(key) ?? 0;
    this.customCounters.set(key, current + 1);
  }

  private renderSettlementMetrics(): string[] {
    const lines = [
      "# HELP stellarsettle_settlement_stage_count Settlements currently in each stage.",
      "# TYPE stellarsettle_settlement_stage_count gauge",
    ];
    for (const stage of SETTLEMENT_STAGES) {
      lines.push(
        `stellarsettle_settlement_stage_count{stage="${stage}"} ${this.settlementStageCounts.get(stage) ?? 0}`
      );
    }

    lines.push(
      "# HELP stellarsettle_settlement_oldest_pending_age_seconds Age in seconds of the oldest matured settlement still pending.",
      "# TYPE stellarsettle_settlement_oldest_pending_age_seconds gauge",
      `stellarsettle_settlement_oldest_pending_age_seconds ${this.settlementOldestPendingAgeSeconds}`,
      "# HELP stellarsettle_settlement_transitions_total Settlement flows reaching a terminal outcome.",
      "# TYPE stellarsettle_settlement_transitions_total counter"
    );
    for (const outcome of SETTLEMENT_OUTCOMES) {
      lines.push(
        `stellarsettle_settlement_transitions_total{outcome="${outcome}"} ${this.settlementOutcomeCounts.get(outcome) ?? 0}`
      );
    }

    lines.push(
      "# HELP stellarsettle_settlement_retries_total Matured settlements that failed and will be retried.",
      "# TYPE stellarsettle_settlement_retries_total counter",
      `stellarsettle_settlement_retries_total ${this.settlementRetryCount}`,
      ...this.settlementQueueLatency.render(
        "stellarsettle_settlement_queue_latency_seconds",
        "Seconds between a settlement's due date and the start of its processing."
      )
    );

    return lines;
  }

  private renderDbTransactionMetrics(): string[] {
    const lines = [
      "# HELP stellarsettle_db_transaction_duration_seconds Time spent inside an instrumented database transaction's callback.",
      "# TYPE stellarsettle_db_transaction_duration_seconds histogram",
    ];
    for (const [operation, histogram] of this.dbTransactionDurationByOperation.entries()) {
      lines.push(
        ...histogram.render(
          "stellarsettle_db_transaction_duration_seconds",
          "",
          `operation="${escapeLabelValue(operation)}"`
        )
      );
    }

    lines.push(
      "# HELP stellarsettle_db_transaction_queue_wait_seconds Time between requesting an instrumented transaction and its callback starting; a proxy for pool/lock contention.",
      "# TYPE stellarsettle_db_transaction_queue_wait_seconds histogram"
    );
    for (const [operation, histogram] of this.dbTransactionQueueWaitByOperation.entries()) {
      lines.push(
        ...histogram.render(
          "stellarsettle_db_transaction_queue_wait_seconds",
          "",
          `operation="${escapeLabelValue(operation)}"`
        )
      );
    }

    return lines;
  }

  private renderJobQueueMetrics(): string[] {
    const lines = [
      "# HELP stellarsettle_job_queue_depth Persisted jobs currently in each state, by job family.",
      "# TYPE stellarsettle_job_queue_depth gauge",
    ];
    for (const family of JOB_QUEUE_FAMILIES) {
      for (const state of JOB_QUEUE_STATES) {
        lines.push(
          `stellarsettle_job_queue_depth{family="${family}",state="${state}"} ${
            this.jobQueueDepth.get(`${family}|${state}`) ?? 0
          }`
        );
      }
    }

    lines.push(
      "# HELP stellarsettle_job_queue_oldest_pending_age_seconds Age in seconds of the oldest pending job, by job family.",
      "# TYPE stellarsettle_job_queue_oldest_pending_age_seconds gauge"
    );
    for (const family of JOB_QUEUE_FAMILIES) {
      lines.push(
        `stellarsettle_job_queue_oldest_pending_age_seconds{family="${family}"} ${
          this.jobQueueOldestPendingAgeSeconds.get(family) ?? 0
        }`
      );
    }

    return lines;
  }

  private renderSecretRotationMetrics(): string[] {
    const lines = [
      "# HELP stellarsettle_secret_rotation_age_days Age in days of configured secrets; 0 when unknown.",
      "# TYPE stellarsettle_secret_rotation_age_days gauge",
      "# HELP stellarsettle_secret_rotation_status Configured secret rotation state (one active state label per secret).",
      "# TYPE stellarsettle_secret_rotation_status gauge",
    ];
    for (const status of this.secretRotationStatuses) {
      const labels = `secret_name="${escapeLabelValue(status.secretName)}",source_class="${escapeLabelValue(
        status.sourceClass
      )}",secret_class="${escapeLabelValue(status.secretClass)}"`;
      lines.push(
        `stellarsettle_secret_rotation_age_days{${labels}} ${status.ageDays ?? 0}`,
        `stellarsettle_secret_rotation_status{${labels},state="${status.state}"} 1`
      );
    }
    return lines;
  }
}

export function getMetricsContentType(): string {
  return PROMETHEUS_CONTENT_TYPE;
}
