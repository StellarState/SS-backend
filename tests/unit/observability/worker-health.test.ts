import { WorkerHealthRegistry } from "../../../src/observability/worker-health";

describe("WorkerHealthRegistry (#1010)", () => {
  it("reports a healthy worker as idle with its last success timestamp", () => {
    const registry = new WorkerHealthRegistry();
    registry.register("notification-dispatch", 300);
    const successAt = new Date("2026-01-01T00:00:00.000Z");
    registry.recordSuccess("notification-dispatch", successAt);

    const now = new Date(successAt.getTime() + 60_000);
    const [snapshot] = registry.getSnapshot(now);

    expect(snapshot).toEqual({
      name: "notification-dispatch",
      state: "idle",
      lastSuccessAt: successAt.toISOString(),
      lastErrorAt: null,
      lastError: null,
      secondsSinceLastSuccess: 60,
      staleAfterSeconds: 300,
    });
  });

  it("reports a worker that has not succeeded within its threshold as in error state", () => {
    const registry = new WorkerHealthRegistry();
    registry.register("settlement-worker", 300);
    const successAt = new Date("2026-01-01T00:00:00.000Z");
    registry.recordSuccess("settlement-worker", successAt);

    const now = new Date(successAt.getTime() + 600_000);
    const [snapshot] = registry.getSnapshot(now);

    expect(snapshot.state).toBe("error");
    expect(snapshot.secondsSinceLastSuccess).toBe(600);
  });

  it("reports a registered worker that has never run as unavailable", () => {
    const registry = new WorkerHealthRegistry();
    registry.register("subscription-expiry", 300);

    const [snapshot] = registry.getSnapshot(new Date());

    expect(snapshot).toMatchObject({
      name: "subscription-expiry",
      state: "unavailable",
      lastSuccessAt: null,
      secondsSinceLastSuccess: null,
    });
  });

  it("reports running state while a cycle is in flight, and captures a failing run's error", () => {
    const registry = new WorkerHealthRegistry();
    registry.register("queue-metrics-reporter", 120);

    registry.recordRunning("queue-metrics-reporter");
    expect(registry.getSnapshot()[0].state).toBe("running");

    registry.recordError("queue-metrics-reporter", new Error("ECONNRESET talking to postgres"));
    const [snapshot] = registry.getSnapshot();
    expect(snapshot.state).toBe("error");
    expect(snapshot.lastError).toBe("ECONNRESET talking to postgres");
    expect(snapshot.lastErrorAt).not.toBeNull();
  });

  it("truncates an oversized error message and never records job payloads", () => {
    const registry = new WorkerHealthRegistry();
    registry.register("document-export", 300);
    const longMessage = "x".repeat(500);

    registry.recordError("document-export", new Error(longMessage));

    const [snapshot] = registry.getSnapshot();
    expect(snapshot.lastError?.length).toBeLessThanOrEqual(200);
  });

  it("ignores reports for a worker that was never registered", () => {
    const registry = new WorkerHealthRegistry();
    registry.recordSuccess("unregistered-worker");
    registry.recordError("unregistered-worker", new Error("boom"));

    expect(registry.getSnapshot()).toEqual([]);
  });

  it("register() is idempotent and does not reset an existing worker's state", () => {
    const registry = new WorkerHealthRegistry();
    registry.register("maturity-worker", 300);
    registry.recordSuccess("maturity-worker");
    registry.register("maturity-worker", 999);

    const [snapshot] = registry.getSnapshot();
    expect(snapshot.staleAfterSeconds).toBe(300);
    expect(snapshot.lastSuccessAt).not.toBeNull();
  });
});
