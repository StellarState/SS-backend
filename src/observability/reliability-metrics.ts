import type { MetricsRegistry } from "./metrics";

let registry: MetricsRegistry | undefined;
export function setReliabilityMetricsRegistry(value: MetricsRegistry | undefined): void {
  registry = value;
}

/** Callers use fixed names: wallet, event and correlation IDs belong in logs. */
export function recordReliabilityMetric(name: string, count = 1): void {
  if (!registry) return;
  registry.addCounter(`stellarsettle_${name}`, count);
}

/** `operation` must be a fixed name chosen by the caller, never an entity id. */
export function recordDbTransactionDuration(operation: string, seconds: number): void {
  registry?.observeDbTransactionDuration(operation, seconds);
}

/** `operation` must be a fixed name chosen by the caller, never an entity id. */
export function recordDbTransactionQueueWait(operation: string, seconds: number): void {
  registry?.observeDbTransactionQueueWait(operation, seconds);
}
