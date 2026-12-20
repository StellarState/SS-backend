import { createHash, randomUUID } from "crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { AppLogger } from "../observability/logger";
import { logger as globalLogger } from "../observability/logger";
import { ServiceError } from "../utils/service-error";

export type RebalanceIntentStatus =
  "pending" | "executing" | "completed" | "compensating" | "compensated" | "compensation_failed";

export type RebalanceStepStatus =
  "pending" | "succeeded" | "failed" | "compensated" | "compensation_failed";

export interface RebalanceTransferLeg {
  source: string;
  target: string;
  amount: string;
}

export interface RebalanceStepState {
  stepIndex: number;
  idempotencyKey: string;
  source: string;
  target: string;
  amount: string;
  status: RebalanceStepStatus;
  attempts: number;
  txReference: string | null;
  compensationTxReference: string | null;
  lastError: string | null;
  updatedAt: string;
}

export type RebalanceIntentAuditAction =
  | "intent_created"
  | "step_succeeded"
  | "step_failed"
  | "compensation_started"
  | "step_compensated"
  | "step_compensation_failed"
  | "intent_completed"
  | "intent_compensated"
  | "intent_compensation_failed";

export interface RebalanceIntentAuditEntry {
  id: string;
  intentId: string;
  action: RebalanceIntentAuditAction;
  actor: string;
  timestamp: string;
  stepIndex?: number;
  details: Record<string, unknown>;
}

export interface PoolRebalanceIntent {
  intentId: string;
  rebalanceId: string;
  poolId: string;
  snapshotId: string;
  requestedBy: string;
  status: RebalanceIntentStatus;
  steps: RebalanceStepState[];
  auditTrail: RebalanceIntentAuditEntry[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface RebalanceOperatorOutcome {
  intentId: string;
  rebalanceId: string;
  poolId: string;
  snapshotId: string;
  status: RebalanceIntentStatus;
  requiresOperatorAction: boolean;
  totalSteps: number;
  succeededSteps: number;
  failedSteps: number;
  compensatedSteps: number;
  uncompensatedSteps: RebalanceStepState[];
  auditTrail: RebalanceIntentAuditEntry[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface PoolRebalanceIntentStore {
  load(intentId: string): Promise<PoolRebalanceIntent | null>;
  save(intent: PoolRebalanceIntent): Promise<void>;
  listAll(): Promise<PoolRebalanceIntent[]>;
}

function cloneIntent(intent: PoolRebalanceIntent): PoolRebalanceIntent {
  return {
    ...intent,
    steps: intent.steps.map((s) => ({ ...s })),
    auditTrail: intent.auditTrail.map((a) => ({ ...a, details: { ...a.details } })),
  };
}

export class InMemoryPoolRebalanceIntentStore implements PoolRebalanceIntentStore {
  private readonly intents = new Map<string, PoolRebalanceIntent>();

  async load(intentId: string): Promise<PoolRebalanceIntent | null> {
    const found = this.intents.get(intentId);
    return found ? cloneIntent(found) : null;
  }

  async save(intent: PoolRebalanceIntent): Promise<void> {
    this.intents.set(intent.intentId, cloneIntent(intent));
  }

  async listAll(): Promise<PoolRebalanceIntent[]> {
    return Array.from(this.intents.values()).map(cloneIntent);
  }
}

/**
 * Restart-safe file-backed durable intent store using atomic temp-file write + rename.
 */
export class FilePoolRebalanceIntentStore implements PoolRebalanceIntentStore {
  constructor(private readonly filePath: string) {}

  private readAll(): Record<string, PoolRebalanceIntent> {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, PoolRebalanceIntent>;
      }
    } catch {
      // Fresh store
    }
    return {};
  }

  private writeAll(data: Record<string, PoolRebalanceIntent>): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  async load(intentId: string): Promise<PoolRebalanceIntent | null> {
    const found = this.readAll()[intentId];
    return found ? cloneIntent(found) : null;
  }

  async save(intent: PoolRebalanceIntent): Promise<void> {
    const all = this.readAll();
    all[intent.intentId] = cloneIntent(intent);
    this.writeAll(all);
  }

  async listAll(): Promise<PoolRebalanceIntent[]> {
    return Object.values(this.readAll()).map(cloneIntent);
  }
}

export interface PoolRebalanceStepProvider {
  executeTransfer(step: {
    intentId: string;
    poolId: string;
    stepIndex: number;
    idempotencyKey: string;
    source: string;
    target: string;
    amount: string;
  }): Promise<{ txReference: string }>;

  compensateTransfer(step: {
    intentId: string;
    poolId: string;
    stepIndex: number;
    idempotencyKey: string;
    source: string;
    target: string;
    amount: string;
    originalTxReference: string | null;
  }): Promise<{ txReference: string }>;
}

export interface PoolRebalanceIntentServiceDependencies {
  store?: PoolRebalanceIntentStore;
  provider: PoolRebalanceStepProvider;
  maxStepRetries?: number;
  logger?: AppLogger;
  now?: () => Date;
}

function buildStepIdempotencyKey(
  intentId: string,
  stepIndex: number,
  leg: RebalanceTransferLeg
): string {
  return createHash("sha256")
    .update(`${intentId}::${stepIndex}::${leg.source}::${leg.target}::${leg.amount}`)
    .digest("hex");
}

function isRetryableProviderError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "retryable" in error) {
    return Boolean((error as { retryable?: unknown }).retryable);
  }
  return false;
}

/**
 * Coordinates durable, restart-safe pool rebalance intents with per-step
 * idempotency, bounded retry for transient failures, automatic reverse-order
 * compensation for partial failures, and operator-visible terminal outcomes.
 */
export class PoolRebalanceIntentService {
  private readonly store: PoolRebalanceIntentStore;
  private readonly provider: PoolRebalanceStepProvider;
  private readonly maxStepRetries: number;
  private readonly logger: AppLogger;
  private readonly now: () => Date;

  constructor(deps: PoolRebalanceIntentServiceDependencies) {
    this.store = deps.store ?? new InMemoryPoolRebalanceIntentStore();
    this.provider = deps.provider;
    this.maxStepRetries = Math.max(1, deps.maxStepRetries ?? 2);
    this.logger = (deps.logger ?? globalLogger).child({
      component: "pool-rebalance-intent",
    });
    this.now = deps.now ?? (() => new Date());
  }

  async createIntent(input: {
    intentId?: string;
    rebalanceId: string;
    poolId: string;
    snapshotId: string;
    requestedBy: string;
    transfers: RebalanceTransferLeg[];
  }): Promise<PoolRebalanceIntent> {
    if (!input.transfers || input.transfers.length === 0) {
      throw new ServiceError(
        "EMPTY_REBALANCE_INTENT",
        "At least one transfer leg is required to create a rebalance intent.",
        400
      );
    }

    const intentId = input.intentId?.trim() || `rebal-intent-${randomUUID()}`;
    const existing = await this.store.load(intentId);
    if (existing) {
      return existing;
    }

    const nowIso = this.now().toISOString();
    const steps: RebalanceStepState[] = input.transfers.map((leg, idx) => ({
      stepIndex: idx,
      idempotencyKey: buildStepIdempotencyKey(intentId, idx, leg),
      source: leg.source,
      target: leg.target,
      amount: leg.amount,
      status: "pending",
      attempts: 0,
      txReference: null,
      compensationTxReference: null,
      lastError: null,
      updatedAt: nowIso,
    }));

    const intent: PoolRebalanceIntent = {
      intentId,
      rebalanceId: input.rebalanceId,
      poolId: input.poolId,
      snapshotId: input.snapshotId,
      requestedBy: input.requestedBy,
      status: "pending",
      steps,
      auditTrail: [
        {
          id: randomUUID(),
          intentId,
          action: "intent_created",
          actor: input.requestedBy,
          timestamp: nowIso,
          details: {
            rebalanceId: input.rebalanceId,
            poolId: input.poolId,
            snapshotId: input.snapshotId,
            stepCount: steps.length,
          },
        },
      ],
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: null,
    };

    await this.store.save(intent);
    return intent;
  }

  /**
   * Executes or resumes a durable rebalance intent. Already-succeeded steps are
   * never repeated. If a step fails after earlier steps succeeded, reverse-order
   * compensation runs automatically so partial rebalances never end in a silent
   * terminal state.
   */
  async executeIntent(
    intentId: string,
    actor = "rebalance-worker"
  ): Promise<RebalanceOperatorOutcome> {
    const intent = await this.store.load(intentId);
    if (!intent) {
      throw new ServiceError("REBALANCE_INTENT_NOT_FOUND", "Rebalance intent not found.", 404);
    }

    if (
      intent.status === "completed" ||
      intent.status === "compensated" ||
      intent.status === "compensation_failed"
    ) {
      return this.toOutcome(intent);
    }

    // If restarting mid-compensation, resume compensation directly without re-running forward transfers
    if (intent.status === "compensating") {
      await this.runCompensation(intent, actor, "resumed_after_restart");
      return this.toOutcome(intent);
    }

    intent.status = "executing";
    intent.updatedAt = this.now().toISOString();
    await this.store.save(intent);

    let failedStepIndex: number | null = null;
    let failureMessage = "";

    for (const step of intent.steps) {
      // Idempotency guarantee: never repeat already-succeeded transfers
      if (step.status === "succeeded") {
        continue;
      }

      let succeeded = false;
      for (let attempt = 1; attempt <= this.maxStepRetries; attempt += 1) {
        step.attempts += 1;
        step.updatedAt = this.now().toISOString();
        try {
          const res = await this.provider.executeTransfer({
            intentId: intent.intentId,
            poolId: intent.poolId,
            stepIndex: step.stepIndex,
            idempotencyKey: step.idempotencyKey,
            source: step.source,
            target: step.target,
            amount: step.amount,
          });
          step.status = "succeeded";
          step.txReference = res.txReference;
          step.lastError = null;
          step.updatedAt = this.now().toISOString();
          intent.updatedAt = step.updatedAt;

          intent.auditTrail.push({
            id: randomUUID(),
            intentId: intent.intentId,
            action: "step_succeeded",
            actor,
            timestamp: step.updatedAt,
            stepIndex: step.stepIndex,
            details: {
              idempotencyKey: step.idempotencyKey,
              txReference: res.txReference,
              attempts: step.attempts,
            },
          });

          // Persist immediately after each transfer succeeds so restarts never repeat it
          await this.store.save(intent);
          succeeded = true;
          break;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          step.lastError = message;
          step.updatedAt = this.now().toISOString();
          intent.updatedAt = step.updatedAt;

          const retryable = isRetryableProviderError(error);
          if (!retryable || attempt === this.maxStepRetries) {
            step.status = "failed";
            intent.auditTrail.push({
              id: randomUUID(),
              intentId: intent.intentId,
              action: "step_failed",
              actor,
              timestamp: step.updatedAt,
              stepIndex: step.stepIndex,
              details: {
                idempotencyKey: step.idempotencyKey,
                attempts: step.attempts,
                retryable,
                error: message,
              },
            });
            await this.store.save(intent);
            failedStepIndex = step.stepIndex;
            failureMessage = message;
            break;
          }
          await this.store.save(intent);
        }
      }

      if (!succeeded) {
        break;
      }
    }

    if (failedStepIndex === null) {
      const doneAt = this.now().toISOString();
      intent.status = "completed";
      intent.updatedAt = doneAt;
      intent.completedAt = doneAt;
      intent.auditTrail.push({
        id: randomUUID(),
        intentId: intent.intentId,
        action: "intent_completed",
        actor,
        timestamp: doneAt,
        details: { totalSteps: intent.steps.length },
      });
      await this.store.save(intent);
      return this.toOutcome(intent);
    }

    // Failure occurred -> enter compensating state and reverse all previously succeeded steps
    await this.runCompensation(intent, actor, `step ${failedStepIndex} failed: ${failureMessage}`);
    return this.toOutcome(intent);
  }

  async getOutcome(intentId: string): Promise<RebalanceOperatorOutcome | null> {
    const intent = await this.store.load(intentId);
    return intent ? this.toOutcome(intent) : null;
  }

  async listOutcomes(): Promise<RebalanceOperatorOutcome[]> {
    const all = await this.store.listAll();
    return all.map((intent) => this.toOutcome(intent));
  }

  private async runCompensation(
    intent: PoolRebalanceIntent,
    actor: string,
    reason: string
  ): Promise<void> {
    const startedAt = this.now().toISOString();
    intent.status = "compensating";
    intent.updatedAt = startedAt;
    intent.auditTrail.push({
      id: randomUUID(),
      intentId: intent.intentId,
      action: "compensation_started",
      actor,
      timestamp: startedAt,
      details: { reason },
    });
    await this.store.save(intent);

    // Compensate already-succeeded steps in reverse order
    const toCompensate = intent.steps
      .filter((s) => s.status === "succeeded")
      .sort((a, b) => b.stepIndex - a.stepIndex);

    let allCompensated = true;

    for (const step of toCompensate) {
      try {
        const compRes = await this.provider.compensateTransfer({
          intentId: intent.intentId,
          poolId: intent.poolId,
          stepIndex: step.stepIndex,
          idempotencyKey: `${step.idempotencyKey}:compensate`,
          source: step.target,
          target: step.source,
          amount: step.amount,
          originalTxReference: step.txReference,
        });

        step.status = "compensated";
        step.compensationTxReference = compRes.txReference;
        step.updatedAt = this.now().toISOString();
        intent.updatedAt = step.updatedAt;
        intent.auditTrail.push({
          id: randomUUID(),
          intentId: intent.intentId,
          action: "step_compensated",
          actor,
          timestamp: step.updatedAt,
          stepIndex: step.stepIndex,
          details: {
            originalTxReference: step.txReference,
            compensationTxReference: compRes.txReference,
          },
        });
        await this.store.save(intent);
      } catch (error) {
        allCompensated = false;
        const message = error instanceof Error ? error.message : String(error);
        step.status = "compensation_failed";
        step.lastError = message;
        step.updatedAt = this.now().toISOString();
        intent.updatedAt = step.updatedAt;
        intent.auditTrail.push({
          id: randomUUID(),
          intentId: intent.intentId,
          action: "step_compensation_failed",
          actor,
          timestamp: step.updatedAt,
          stepIndex: step.stepIndex,
          details: {
            originalTxReference: step.txReference,
            error: message,
          },
        });
        await this.store.save(intent);
      }
    }

    const finishedAt = this.now().toISOString();
    intent.status = allCompensated ? "compensated" : "compensation_failed";
    intent.updatedAt = finishedAt;
    intent.completedAt = finishedAt;
    intent.auditTrail.push({
      id: randomUUID(),
      intentId: intent.intentId,
      action: allCompensated ? "intent_compensated" : "intent_compensation_failed",
      actor,
      timestamp: finishedAt,
      details: {
        compensatedCount: intent.steps.filter((s) => s.status === "compensated").length,
        uncompensatedCount: intent.steps.filter((s) => s.status === "compensation_failed").length,
      },
    });
    await this.store.save(intent);

    if (!allCompensated) {
      this.logger.error("Pool rebalance compensation failed; operator intervention required.", {
        intentId: intent.intentId,
        rebalanceId: intent.rebalanceId,
        poolId: intent.poolId,
      });
    }
  }

  private toOutcome(intent: PoolRebalanceIntent): RebalanceOperatorOutcome {
    const uncompensatedSteps = intent.steps
      .filter((s) => s.status === "compensation_failed")
      .map((s) => ({ ...s }));

    return {
      intentId: intent.intentId,
      rebalanceId: intent.rebalanceId,
      poolId: intent.poolId,
      snapshotId: intent.snapshotId,
      status: intent.status,
      requiresOperatorAction: intent.status === "compensation_failed",
      totalSteps: intent.steps.length,
      succeededSteps: intent.steps.filter((s) => s.status === "succeeded").length,
      failedSteps: intent.steps.filter((s) => s.status === "failed").length,
      compensatedSteps: intent.steps.filter((s) => s.status === "compensated").length,
      uncompensatedSteps,
      auditTrail: intent.auditTrail.map((a) => ({ ...a, details: { ...a.details } })),
      createdAt: intent.createdAt,
      updatedAt: intent.updatedAt,
      completedAt: intent.completedAt,
    };
  }
}
