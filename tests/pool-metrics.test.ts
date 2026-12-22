import { MetricsRegistry } from "../src/observability/metrics";

describe("MetricsRegistry pool saturation metrics", () => {
  it("omits pool gauges when no sample has been recorded", () => {
    const registry = new MetricsRegistry();
    const output = registry.renderPrometheusMetrics();

    expect(output).not.toContain("stellarsettle_db_pool_active_connections");
  });

  it("renders pool saturation gauges distinct from query latency metrics", () => {
    const registry = new MetricsRegistry();

    registry.recordPoolSample({
      activeCount: 16,
      idleCount: 4,
      waitingCount: 3,
      utilisation: 0.8,
      max: 20,
      acquireFailures: 2,
    });

    const output = registry.renderPrometheusMetrics();

    expect(output).toContain("stellarsettle_db_pool_active_connections 16");
    expect(output).toContain("stellarsettle_db_pool_idle_connections 4");
    expect(output).toContain("stellarsettle_db_pool_waiting_requests 3");
    expect(output).toContain("stellarsettle_db_pool_utilisation_ratio 0.8");
    expect(output).toContain("stellarsettle_db_pool_max_connections 20");
    expect(output).toContain("stellarsettle_db_pool_acquire_failures_total 2");

    // Pool saturation gauges must not be confused with HTTP latency histograms.
    expect(output).not.toMatch(/stellarsettle_db_pool.*duration/);
  });

  it("never emits unbounded identifiers (wallet, invoice) in pool labels", () => {
    const registry = new MetricsRegistry();

    registry.recordPoolSample({
      activeCount: 1,
      idleCount: 1,
      waitingCount: 0,
      utilisation: 0.05,
      max: 20,
      acquireFailures: 0,
    });

    const output = registry.renderPrometheusMetrics();

    expect(output).not.toMatch(/wallet|invoice/i);
  });

  it("clears pool gauges when recordPoolSample is given null", () => {
    const registry = new MetricsRegistry();

    registry.recordPoolSample({
      activeCount: 5,
      idleCount: 5,
      waitingCount: 0,
      utilisation: 0.25,
      max: 20,
      acquireFailures: 0,
    });
    registry.recordPoolSample(null);

    const output = registry.renderPrometheusMetrics();

    expect(output).not.toContain("stellarsettle_db_pool_active_connections");
  });
});
