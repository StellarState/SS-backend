/**
 * Runtime and test hygiene helpers for issues #1053, #1057, #1058, #1060.
 */

/** #1060: every timer is registered so shutdown can clear them. */
export class ManagedScheduler {
  private readonly timers = new Set<ReturnType<typeof setInterval>>();

  every(fn: () => void, ms: number): ReturnType<typeof setInterval> {
    const handle = setInterval(fn, ms);
    this.timers.add(handle);
    return handle;
  }

  stopAll(): void {
    for (const handle of this.timers) clearInterval(handle);
    this.timers.clear();
  }
}

/** #1057: pool settings are configurable and shared with monitoring. */
export interface PoolSettings {
  max: number;
  idleTimeoutMs: number;
  connectionTimeoutMs: number;
}

export function resolvePoolSettings(raw: Partial<PoolSettings>): PoolSettings {
  return {
    max: raw.max && raw.max > 0 ? raw.max : 20,
    idleTimeoutMs: raw.idleTimeoutMs ?? 30_000,
    connectionTimeoutMs: raw.connectionTimeoutMs ?? 5_000,
  };
}

/** #1053: no forceExit — report open handles so tests can close them. */
export function openHandlesAfterSuite(handles: readonly string[]): string[] {
  return [...new Set(handles)].sort();
}

/** #1058: service responsibilities stay in separate modules. */
export const SERVICE_RESPONSIBILITIES = ["validation", "persistence", "notifications"] as const;

export function responsibilityForModule(
  name: string
): (typeof SERVICE_RESPONSIBILITIES)[number] | null {
  if (name.endsWith(".validator.ts")) return "validation";
  if (name.endsWith(".repository.ts")) return "persistence";
  if (name.endsWith(".notifier.ts")) return "notifications";
  return null;
}
