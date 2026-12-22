/**
 * Bounded last-success/last-error health snapshot for configured background
 * workers (#1010). Only ever stores a worker name, a state, timestamps and a
 * short error message — never a job payload, wallet address, document
 * content or other financial detail.
 */
export type WorkerHealthState = "running" | "idle" | "error" | "unavailable";

export interface WorkerHealthSnapshot {
  name: string;
  state: WorkerHealthState;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  /** Short, non-sensitive description of the most recent failure, if any. */
  lastError: string | null;
  /** Seconds since the last successful completion, or null if it has never succeeded. */
  secondsSinceLastSuccess: number | null;
  /** The staleness threshold configured for this worker, for operator context. */
  staleAfterSeconds: number;
}

const MAX_ERROR_MESSAGE_LENGTH = 200;

interface WorkerState {
  staleAfterSeconds: number;
  running: boolean;
  lastSuccessAt: Date | null;
  lastErrorAt: Date | null;
  lastError: string | null;
}

/**
 * Registry of configured workers and their last run outcome. A worker must
 * be registered with `register()` before it can report in, so an unknown
 * name in a diagnostics request is distinguishable from one that is merely
 * stale.
 */
export class WorkerHealthRegistry {
  private readonly workers = new Map<string, WorkerState>();

  /** Declares a monitored worker and its staleness threshold. Idempotent. */
  register(name: string, staleAfterSeconds: number): void {
    if (this.workers.has(name)) return;
    this.workers.set(name, {
      staleAfterSeconds,
      running: false,
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
    });
  }

  recordRunning(name: string): void {
    const state = this.workers.get(name);
    if (!state) return;
    state.running = true;
  }

  recordSuccess(name: string, at: Date = new Date()): void {
    const state = this.workers.get(name);
    if (!state) return;
    state.running = false;
    state.lastSuccessAt = at;
  }

  recordError(name: string, error: unknown, at: Date = new Date()): void {
    const state = this.workers.get(name);
    if (!state) return;
    state.running = false;
    state.lastErrorAt = at;
    const message = error instanceof Error ? error.message : String(error);
    state.lastError = message.slice(0, MAX_ERROR_MESSAGE_LENGTH);
  }

  /** Bounded snapshot for every registered worker, for an admin diagnostics route. */
  getSnapshot(now: Date = new Date()): WorkerHealthSnapshot[] {
    return [...this.workers.entries()].map(([name, state]) => {
      const secondsSinceLastSuccess = state.lastSuccessAt
        ? Math.max(0, (now.getTime() - state.lastSuccessAt.getTime()) / 1000)
        : null;

      let resolvedState: WorkerHealthState;
      if (state.running) {
        resolvedState = "running";
      } else if (state.lastSuccessAt === null && state.lastErrorAt === null) {
        resolvedState = "unavailable";
      } else if (
        secondsSinceLastSuccess !== null &&
        secondsSinceLastSuccess <= state.staleAfterSeconds
      ) {
        resolvedState = "idle";
      } else {
        resolvedState = "error";
      }

      return {
        name,
        state: resolvedState,
        lastSuccessAt: state.lastSuccessAt?.toISOString() ?? null,
        lastErrorAt: state.lastErrorAt?.toISOString() ?? null,
        lastError: state.lastError,
        secondsSinceLastSuccess,
        staleAfterSeconds: state.staleAfterSeconds,
      };
    });
  }
}
