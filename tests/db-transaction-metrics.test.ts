import { DataSource, EntityManager } from "typeorm";
import { instrumentedTransaction } from "../src/utils/db-transaction-metrics";
import { MetricsRegistry } from "../src/observability/metrics";
import { setReliabilityMetricsRegistry } from "../src/observability/reliability-metrics";

describe("instrumentedTransaction", () => {
  let registry: MetricsRegistry;
  let mockEntityManager: jest.Mocked<EntityManager>;
  let mockDataSource: jest.Mocked<DataSource>;

  beforeEach(() => {
    registry = new MetricsRegistry();
    setReliabilityMetricsRegistry(registry);
    mockEntityManager = {} as jest.Mocked<EntityManager>;
    mockDataSource = {
      transaction: jest.fn().mockImplementation((cb) => cb(mockEntityManager)),
    } as unknown as jest.Mocked<DataSource>;
  });

  afterEach(() => {
    setReliabilityMetricsRegistry(undefined);
  });

  it("returns the callback's resolved value", async () => {
    const result = await instrumentedTransaction(mockDataSource, "test_op", async () => "ok");
    expect(result).toBe("ok");
  });

  it("passes the transaction's entity manager through to the callback", async () => {
    const fn = jest.fn().mockResolvedValue(undefined);
    await instrumentedTransaction(mockDataSource, "test_op", fn);
    expect(fn).toHaveBeenCalledWith(mockEntityManager);
  });

  it("records duration and queue-wait metrics for a successful transaction", async () => {
    await instrumentedTransaction(mockDataSource, "test_op", async () => "ok");

    const rendered = registry.renderPrometheusMetrics();
    expect(rendered).toContain(
      'stellarsettle_db_transaction_duration_seconds_count{operation="test_op"'
    );
    expect(rendered).toContain(
      'stellarsettle_db_transaction_queue_wait_seconds_count{operation="test_op"'
    );
  });

  it("still records metrics and rethrows when the callback fails", async () => {
    const failure = new Error("boom");
    await expect(
      instrumentedTransaction(mockDataSource, "test_op_failure", async () => {
        throw failure;
      })
    ).rejects.toThrow(failure);

    const rendered = registry.renderPrometheusMetrics();
    expect(rendered).toContain(
      'stellarsettle_db_transaction_duration_seconds_count{operation="test_op_failure"'
    );
  });

  it("uses separate metric series per operation name", async () => {
    await instrumentedTransaction(mockDataSource, "op_a", async () => undefined);
    await instrumentedTransaction(mockDataSource, "op_b", async () => undefined);

    const rendered = registry.renderPrometheusMetrics();
    expect(rendered).toContain('operation="op_a"');
    expect(rendered).toContain('operation="op_b"');
  });
});
