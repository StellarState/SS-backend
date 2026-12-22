import { InMemoryNotificationJobStore } from "../../../src/lib/notification-job-store";
import { MetricsRegistry } from "../../../src/observability/metrics";
import { reportNotificationQueueMetrics } from "../../../src/workers/queue-metrics-reporter.worker";

const event = {
  kind: "funded" as const,
  invoice: { id: "inv-1", sellerId: "seller-1", invoiceNumber: "INV-001" },
};

describe("reportNotificationQueueMetrics (#1011)", () => {
  it("writes pending/processing/dead counts and oldest-pending age into the metrics registry", async () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    const store = new InMemoryNotificationJobStore({ now: () => now });
    await store.create({
      eventId: "evt-1",
      event,
      nextAttemptAt: new Date(now.getTime() - 30_000),
    });
    await store.create({ eventId: "evt-2", event, nextAttemptAt: new Date(now.getTime() - 5_000) });
    await store.claimDue({ workerId: "w", now, limit: 1, leaseMs: 60_000 });

    const metrics = new MetricsRegistry();
    await reportNotificationQueueMetrics(store, metrics, now);

    const rendered = metrics.renderPrometheusMetrics();
    expect(rendered).toContain(
      'stellarsettle_job_queue_depth{family="notification",state="pending"} 1'
    );
    expect(rendered).toContain(
      'stellarsettle_job_queue_depth{family="notification",state="processing"} 1'
    );
    expect(rendered).toContain(
      'stellarsettle_job_queue_depth{family="notification",state="dead"} 0'
    );
    expect(rendered).toContain(
      'stellarsettle_job_queue_oldest_pending_age_seconds{family="notification"} 5'
    );
  });

  it("reports a zero oldest-pending age when the queue is empty", async () => {
    const store = new InMemoryNotificationJobStore();
    const metrics = new MetricsRegistry();
    await reportNotificationQueueMetrics(store, metrics, new Date());

    const rendered = metrics.renderPrometheusMetrics();
    expect(rendered).toContain(
      'stellarsettle_job_queue_depth{family="notification",state="pending"} 0'
    );
    expect(rendered).toContain(
      'stellarsettle_job_queue_oldest_pending_age_seconds{family="notification"} 0'
    );
  });
});
