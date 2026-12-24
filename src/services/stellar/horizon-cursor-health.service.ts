import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { AppLogger } from "../../observability/logger";
import { logger as globalLogger } from "../../observability/logger";

export type CursorQuarantineReason =
  | "REVERSED_CURSOR"
  | "REVERSED_LEDGER"
  | "REPEATED_PAGE"
  | "MALFORMED_CURSOR";

export type CursorHealthStatus = "uninitialized" | "healthy" | "lagging" | "quarantined";

export interface HorizonPageRecord {
  pagingToken: string;
  ledger: number;
  txHash?: string;
  payload?: unknown;
}

export interface HorizonPageResponse {
  records: HorizonPageRecord[];
  nextCursor: string | null;
  latestLedger?: number;
}

export interface HorizonCursorCheckpoint {
  streamKey: string;
  lastVerifiedCursor: string | null;
  lastVerifiedLedger: number | null;
  latestObservedLedger: number | null;
  lastVerifiedAt: string | null;
  quarantined: boolean;
  quarantineReason: CursorQuarantineReason | null;
  quarantinedAt: string | null;
  quarantinedCursor: string | null;
  consecutiveRepeatedPages: number;
  totalPagesVerified: number;
  totalRetries: number;
  totalQuarantines: number;
  lastError: string | null;
}

export interface HorizonCursorDiagnostic {
  streamKey: string;
  status: CursorHealthStatus;
  lastVerifiedCursor: string | null;
  lastVerifiedLedger: number | null;
  latestObservedLedger: number | null;
  checkpointLagLedgers: number | null;
  lagAlertThresholdLedgers: number;
  quarantined: boolean;
  quarantineReason: CursorQuarantineReason | null;
  quarantinedAt: string | null;
  quarantinedCursor: string | null;
  totalPagesVerified: number;
  totalRetries: number;
  totalQuarantines: number;
  lastVerifiedAt: string | null;
  lastError: string | null;
}

export interface HorizonCursorCheckpointStore {
  load(streamKey: string): Promise<HorizonCursorCheckpoint | null>;
  save(checkpoint: HorizonCursorCheckpoint): Promise<void>;
  listAll(): Promise<HorizonCursorCheckpoint[]>;
}

export class InMemoryHorizonCursorCheckpointStore implements HorizonCursorCheckpointStore {
  private readonly checkpoints = new Map<string, HorizonCursorCheckpoint>();

  async load(streamKey: string): Promise<HorizonCursorCheckpoint | null> {
    const existing = this.checkpoints.get(streamKey);
    return existing ? { ...existing } : null;
  }

  async save(checkpoint: HorizonCursorCheckpoint): Promise<void> {
    this.checkpoints.set(checkpoint.streamKey, { ...checkpoint });
  }

  async listAll(): Promise<HorizonCursorCheckpoint[]> {
    return Array.from(this.checkpoints.values()).map((c) => ({ ...c }));
  }
}

/**
 * Restart-safe atomic JSON checkpoint store (write-to-temp + rename).
 */
export class FileHorizonCursorCheckpointStore implements HorizonCursorCheckpointStore {
  constructor(private readonly filePath: string) {}

  private readState(): Record<string, HorizonCursorCheckpoint> {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, HorizonCursorCheckpoint>;
      }
    } catch {
      // File does not exist yet or cannot be read; treat as empty.
    }
    return {};
  }

  private writeState(state: Record<string, HorizonCursorCheckpoint>): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    renameSync(tmpPath, this.filePath);
  }

  async load(streamKey: string): Promise<HorizonCursorCheckpoint | null> {
    const state = this.readState();
    const existing = state[streamKey];
    return existing ? { ...existing } : null;
  }

  async save(checkpoint: HorizonCursorCheckpoint): Promise<void> {
    const state = this.readState();
    state[checkpoint.streamKey] = { ...checkpoint };
    this.writeState(state);
  }

  async listAll(): Promise<HorizonCursorCheckpoint[]> {
    return Object.values(this.readState()).map((c) => ({ ...c }));
  }
}

export interface HorizonCursorHealthOptions {
  store?: HorizonCursorCheckpointStore;
  logger?: AppLogger;
  now?: () => Date;
  maxRetries?: number;
  retryDelayMs?: number;
  lagAlertThresholdLedgers?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface HorizonCursorFetchResult {
  outcome: "advanced" | "empty" | "quarantined" | "retry_exhausted";
  records: HorizonPageRecord[];
  checkpoint: HorizonCursorCheckpoint;
  attempts: number;
  error?: string;
}

const CURSOR_PATTERN = /^\d+$/;

export function parseHorizonCursor(cursor: string): bigint | null {
  const trimmed = cursor.trim();
  if (!trimmed || !CURSOR_PATTERN.test(trimmed)) {
    return null;
  }
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

export function compareHorizonCursors(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseHorizonCursor(a);
  const pb = parseHorizonCursor(b);
  if (pa === null || pb === null) {
    return null;
  }
  if (pa < pb) return -1;
  if (pa > pb) return 1;
  return 0;
}

function createInitialCheckpoint(streamKey: string): HorizonCursorCheckpoint {
  return {
    streamKey,
    lastVerifiedCursor: null,
    lastVerifiedLedger: null,
    latestObservedLedger: null,
    lastVerifiedAt: null,
    quarantined: false,
    quarantineReason: null,
    quarantinedAt: null,
    quarantinedCursor: null,
    consecutiveRepeatedPages: 0,
    totalPagesVerified: 0,
    totalRetries: 0,
    totalQuarantines: 0,
    lastError: null,
  };
}

export class HorizonCursorHealthGuard {
  private readonly store: HorizonCursorCheckpointStore;
  private readonly logger: AppLogger;
  private readonly now: () => Date;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly lagAlertThresholdLedgers: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: HorizonCursorHealthOptions = {}) {
    this.store = options.store ?? new InMemoryHorizonCursorCheckpointStore();
    this.logger = (options.logger ?? globalLogger).child({
      component: "horizon-cursor-health",
    });
    this.now = options.now ?? (() => new Date());
    this.maxRetries = Math.max(1, options.maxRetries ?? 3);
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? 50);
    this.lagAlertThresholdLedgers = Math.max(1, options.lagAlertThresholdLedgers ?? 100);
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async getCheckpoint(streamKey: string): Promise<HorizonCursorCheckpoint> {
    return (await this.store.load(streamKey)) ?? createInitialCheckpoint(streamKey);
  }

  /**
   * Validates cursor ordering and repeated-page conditions for a single Horizon
   * page, persisting the last verified cursor and ledger atomically on success
   * or quarantining the stream on anomaly without advancing past corrupt data.
   */
  async validateAndAdvancePage(
    streamKey: string,
    page: HorizonPageResponse
  ): Promise<{
    accepted: boolean;
    checkpoint: HorizonCursorCheckpoint;
    records: HorizonPageRecord[];
  }> {
    const checkpoint = await this.getCheckpoint(streamKey);

    if (page.latestLedger !== undefined && Number.isInteger(page.latestLedger)) {
      checkpoint.latestObservedLedger =
        checkpoint.latestObservedLedger === null
          ? page.latestLedger
          : Math.max(checkpoint.latestObservedLedger, page.latestLedger);
    }

    if (checkpoint.quarantined) {
      await this.store.save(checkpoint);
      return { accepted: false, checkpoint, records: [] };
    }

    const prevCursor = checkpoint.lastVerifiedCursor;
    const prevLedger = checkpoint.lastVerifiedLedger;

    // Empty page check: nextCursor must not regress or repeat an already-quarantined anomaly
    if (page.records.length === 0) {
      if (page.nextCursor !== null && page.nextCursor !== undefined) {
        if (parseHorizonCursor(page.nextCursor) === null) {
          return this.quarantine(checkpoint, "MALFORMED_CURSOR", page.nextCursor);
        }
        if (prevCursor !== null) {
          const cmp = compareHorizonCursors(page.nextCursor, prevCursor);
          if (cmp === null) {
            return this.quarantine(checkpoint, "MALFORMED_CURSOR", page.nextCursor);
          }
          if (cmp < 0) {
            return this.quarantine(checkpoint, "REVERSED_CURSOR", page.nextCursor);
          }
        }
      }
      checkpoint.lastError = null;
      await this.store.save(checkpoint);
      return { accepted: true, checkpoint, records: [] };
    }

    // Validate every record's paging token and ledger ordering strictly
    let runningCursor = prevCursor;
    let runningLedger = prevLedger;

    for (const record of page.records) {
      if (parseHorizonCursor(record.pagingToken) === null) {
        return this.quarantine(checkpoint, "MALFORMED_CURSOR", record.pagingToken);
      }

      if (!Number.isInteger(record.ledger) || record.ledger <= 0) {
        return this.quarantine(checkpoint, "REVERSED_LEDGER", record.pagingToken);
      }

      if (runningCursor !== null) {
        const cmp = compareHorizonCursors(record.pagingToken, runningCursor);
        if (cmp === null) {
          return this.quarantine(checkpoint, "MALFORMED_CURSOR", record.pagingToken);
        }
        if (cmp === 0) {
          return this.quarantine(checkpoint, "REPEATED_PAGE", record.pagingToken);
        }
        if (cmp < 0) {
          return this.quarantine(checkpoint, "REVERSED_CURSOR", record.pagingToken);
        }
      }

      if (runningLedger !== null && record.ledger < runningLedger) {
        return this.quarantine(checkpoint, "REVERSED_LEDGER", record.pagingToken);
      }

      runningCursor = record.pagingToken;
      runningLedger = record.ledger;
    }

    // Validate explicit nextCursor if provided by Horizon
    const lastRecordCursor = page.records[page.records.length - 1].pagingToken;
    let verifiedNextCursor = lastRecordCursor;

    if (page.nextCursor !== null && page.nextCursor !== undefined) {
      if (parseHorizonCursor(page.nextCursor) === null) {
        return this.quarantine(checkpoint, "MALFORMED_CURSOR", page.nextCursor);
      }
      if (prevCursor !== null && compareHorizonCursors(page.nextCursor, prevCursor) === 0) {
        return this.quarantine(checkpoint, "REPEATED_PAGE", page.nextCursor);
      }
      const nextVsLast = compareHorizonCursors(page.nextCursor, lastRecordCursor);
      if (nextVsLast === null) {
        return this.quarantine(checkpoint, "MALFORMED_CURSOR", page.nextCursor);
      }
      if (nextVsLast < 0) {
        return this.quarantine(checkpoint, "REVERSED_CURSOR", page.nextCursor);
      }
      verifiedNextCursor = page.nextCursor;
    }

    // All checks passed: advance persisted checkpoint atomically
    checkpoint.lastVerifiedCursor = verifiedNextCursor;
    checkpoint.lastVerifiedLedger = runningLedger;
    if (
      runningLedger !== null &&
      (checkpoint.latestObservedLedger === null || runningLedger > checkpoint.latestObservedLedger)
    ) {
      checkpoint.latestObservedLedger = runningLedger;
    }
    checkpoint.lastVerifiedAt = this.now().toISOString();
    checkpoint.consecutiveRepeatedPages = 0;
    checkpoint.totalPagesVerified += 1;
    checkpoint.lastError = null;

    await this.store.save(checkpoint);

    return {
      accepted: true,
      checkpoint,
      records: page.records,
    };
  }

  /**
   * Fetches and validates the next page from the last verified cursor with
   * bounded retries. Transient errors retry from the exact same cursor so no
   * ledger records are ever skipped.
   */
  async fetchWithBoundedRetry(
    streamKey: string,
    fetchPage: (cursor: string | null) => Promise<HorizonPageResponse>
  ): Promise<HorizonCursorFetchResult> {
    const initial = await this.getCheckpoint(streamKey);
    if (initial.quarantined) {
      return {
        outcome: "quarantined",
        records: [],
        checkpoint: initial,
        attempts: 0,
      };
    }

    const startCursor = initial.lastVerifiedCursor;
    let lastErrorMessage: string | undefined;

    for (let attempt = 1; attempt <= this.maxRetries; attempt += 1) {
      try {
        const page = await fetchPage(startCursor);
        const validation = await this.validateAndAdvancePage(streamKey, page);

        if (!validation.accepted) {
          return {
            outcome: "quarantined",
            records: [],
            checkpoint: validation.checkpoint,
            attempts: attempt,
          };
        }

        return {
          outcome: validation.records.length > 0 ? "advanced" : "empty",
          records: validation.records,
          checkpoint: validation.checkpoint,
          attempts: attempt,
        };
      } catch (error) {
        lastErrorMessage = error instanceof Error ? error.message : String(error);
        const current = await this.getCheckpoint(streamKey);
        current.totalRetries += 1;
        current.lastError = lastErrorMessage.slice(0, 200);
        await this.store.save(current);

        this.logger.warn("Horizon pagination fetch failed; retrying from last verified cursor.", {
          streamKey,
          cursor: startCursor,
          attempt,
          maxRetries: this.maxRetries,
          error: lastErrorMessage,
        });

        if (attempt < this.maxRetries && this.retryDelayMs > 0) {
          await this.sleep(this.retryDelayMs);
        }
      }
    }

    const failedCheckpoint = await this.getCheckpoint(streamKey);
    return {
      outcome: "retry_exhausted",
      records: [],
      checkpoint: failedCheckpoint,
      attempts: this.maxRetries,
      error: lastErrorMessage,
    };
  }

  async releaseQuarantine(streamKey: string, actor: string): Promise<HorizonCursorCheckpoint> {
    const checkpoint = await this.getCheckpoint(streamKey);
    checkpoint.quarantined = false;
    checkpoint.quarantineReason = null;
    checkpoint.quarantinedAt = null;
    checkpoint.quarantinedCursor = null;
    checkpoint.consecutiveRepeatedPages = 0;
    checkpoint.lastError = null;
    await this.store.save(checkpoint);

    this.logger.info("Horizon cursor quarantine released by operator.", {
      streamKey,
      actor,
      resumeFromCursor: checkpoint.lastVerifiedCursor,
      lastVerifiedLedger: checkpoint.lastVerifiedLedger,
    });

    return checkpoint;
  }

  async getDiagnostic(streamKey: string): Promise<HorizonCursorDiagnostic> {
    const checkpoint = await this.getCheckpoint(streamKey);
    return this.toDiagnostic(checkpoint);
  }

  async getAllDiagnostics(): Promise<HorizonCursorDiagnostic[]> {
    const all = await this.store.listAll();
    return all.map((c) => this.toDiagnostic(c));
  }

  async renderPrometheusMetrics(): Promise<string[]> {
    const diagnostics = await this.getAllDiagnostics();
    const lines: string[] = [
      "# HELP horizon_cursor_checkpoint_lag_ledgers Current ledger lag behind observed Horizon tip",
      "# TYPE horizon_cursor_checkpoint_lag_ledgers gauge",
      "# HELP horizon_cursor_quarantined Whether a Horizon cursor stream is quarantined (1=yes, 0=no)",
      "# TYPE horizon_cursor_quarantined gauge",
      "# HELP horizon_cursor_retries_total Bounded retry attempts for Horizon cursor pagination",
      "# TYPE horizon_cursor_retries_total counter",
    ];

    for (const d of diagnostics) {
      const label = `stream="${d.streamKey.replace(/"/g, '\\"')}"`;
      lines.push(`horizon_cursor_checkpoint_lag_ledgers{${label}} ${d.checkpointLagLedgers ?? 0}`);
      lines.push(`horizon_cursor_quarantined{${label}} ${d.quarantined ? 1 : 0}`);
      lines.push(`horizon_cursor_retries_total{${label}} ${d.totalRetries}`);
    }

    return lines;
  }

  private async quarantine(
    checkpoint: HorizonCursorCheckpoint,
    reason: CursorQuarantineReason,
    badCursor: string
  ): Promise<{
    accepted: false;
    checkpoint: HorizonCursorCheckpoint;
    records: HorizonPageRecord[];
  }> {
    checkpoint.quarantined = true;
    checkpoint.quarantineReason = reason;
    checkpoint.quarantinedAt = this.now().toISOString();
    checkpoint.quarantinedCursor = badCursor;
    checkpoint.totalQuarantines += 1;
    checkpoint.lastError = `Cursor quarantined (${reason}): ${badCursor}`;
    await this.store.save(checkpoint);

    this.logger.error("Horizon pagination cursor quarantined due to ordering/repeat anomaly.", {
      streamKey: checkpoint.streamKey,
      reason,
      badCursor,
      lastVerifiedCursor: checkpoint.lastVerifiedCursor,
      lastVerifiedLedger: checkpoint.lastVerifiedLedger,
    });

    return { accepted: false, checkpoint, records: [] };
  }

  private toDiagnostic(c: HorizonCursorCheckpoint): HorizonCursorDiagnostic {
    const lag =
      c.lastVerifiedLedger !== null && c.latestObservedLedger !== null
        ? Math.max(0, c.latestObservedLedger - c.lastVerifiedLedger)
        : null;

    let status: CursorHealthStatus;
    if (c.quarantined) {
      status = "quarantined";
    } else if (c.lastVerifiedCursor === null) {
      status = "uninitialized";
    } else if (lag !== null && lag > this.lagAlertThresholdLedgers) {
      status = "lagging";
    } else {
      status = "healthy";
    }

    return {
      streamKey: c.streamKey,
      status,
      lastVerifiedCursor: c.lastVerifiedCursor,
      lastVerifiedLedger: c.lastVerifiedLedger,
      latestObservedLedger: c.latestObservedLedger,
      checkpointLagLedgers: lag,
      lagAlertThresholdLedgers: this.lagAlertThresholdLedgers,
      quarantined: c.quarantined,
      quarantineReason: c.quarantineReason,
      quarantinedAt: c.quarantinedAt,
      quarantinedCursor: c.quarantinedCursor,
      totalPagesVerified: c.totalPagesVerified,
      totalRetries: c.totalRetries,
      totalQuarantines: c.totalQuarantines,
      lastVerifiedAt: c.lastVerifiedAt,
      lastError: c.lastError,
    };
  }
}
