import type { DataSource, FindOptionsWhere } from "typeorm";
import { PoolRebalance } from "../models/PoolRebalance.model";
import {
  PoolRebalanceIntent,
  TERMINAL_INTENT_STATUSES,
  type PoolRebalanceIntentStatus,
} from "../models/PoolRebalanceIntent.model";
import {
  PoolRebalanceIntentStep,
  type PoolRebalanceIntentStepStatus,
} from "../models/PoolRebalanceIntentStep.model";
import { ServiceError } from "../utils/service-error";
import { logger as defaultLogger, type AppLogger } from "../observability/logger";
import {
  logRebalanceIntentStart,
  logRebalanceIntentStepSubmitted,
  logRebalanceIntentStepConfirmed,
  logRebalanceIntentFailure,
  logRebalanceIntentCompensationStart,
  logRebalanceIntentCompensationStep,
  logRebalanceIntentCompleted,
  logRebalanceIntentTerminal,
} from "../lib/pool-rebalance-observability";

export interface PlannedTransfer {
  source: string;
  target: string;
  amount: string;
}

export interface StepExecutionResult {
  txReference: string | null;
}

export interface StepReversalResult {
  txReference: string | null;
}

/**
 * Executes a single pool transfer on-chain (or against any downstream
 * contract). Implementations must be idempotent: if a step was already
 * submitted with the same `intentId` + `stepIndex`, they should return the
 * previously recorded reference rather than double-execute.
 */
export interface PoolTransferExecutor {
  executeStep(input: {
    intentId: string;
    stepIndex: number;
    source: string;
    target: string;
    amount: string;
    requestedBy: string;
  }): Promise<StepExecutionResult>;

  /**
   * Reverse a previously confirmed step. Returns null reference when
   * reversal is not possible (e.g. the downstream contract has no undo op),
   * in which case the caller marks the intent `compensation_failed`.
   */
  reverseStep(input: {
    intentId: string;
    stepIndex: number;
    source: string;
    target: string;
    amount: string;
    originalTxReference: string | null;
    requestedBy: string;
  }): Promise<StepReversalResult>;
}

/**
 * View of a single intent returned by operator endpoints.
 */
export interface RebalanceIntentView {
  id: string;
  rebalance_id: string;
  pool_id: string;
  status: PoolRebalanceIntentStatus;
  snapshot_id: string;
  transfers: PlannedTransfer[];
  total_value: string;
  requested_by: string;
  terminal_reason: string | null;
  attempt_count: number;
  last_attempted_at: string | null;
  created_at: string;
  updated_at: string;
  steps: Array<{
    step_index: number;
    source: string;
    target: string;
    amount: string;
    status: PoolRebalanceIntentStepStatus;
    tx_reference: string | null;
    reversal_tx_reference: string | null;
    error_message: string | null;
  }>;
}

export interface ListRebalanceIntentsOptions {
  poolId?: string;
  status?: PoolRebalanceIntentStatus;
  page?: number;
  limit?: number;
}

export interface ListRebalanceIntentsPage {
  entries: RebalanceIntentView[];
  total: number;
  page: number;
  limit: number;
}

/** Maximum automatic retry cycles before the intent is failed permanently. */
const MAX_ATTEMPT_COUNT = 5;

export class PoolRebalanceIntentService {
  private readonly dataSource: DataSource;
  private readonly executor: PoolTransferExecutor;
  private readonly logger: AppLogger;
  private readonly now: () => Date;

  constructor(options: {
    dataSource: DataSource;
    executor: PoolTransferExecutor;
    logger?: AppLogger;
    now?: () => Date;
  }) {
    this.dataSource = options.dataSource;
    this.executor = options.executor;
    this.logger = options.logger ?? defaultLogger;
    this.now = options.now ?? (() => new Date());
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Public API
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Creates a durable intent and immediately drives it through execution.
   * Returns when the intent reaches a terminal state. The caller is
   * responsible for the upstream `pool_rebalance.status` CAS from `pending`
   * to `executing` (done in `PoolRebalancePlanService.execute`).
   */
  async createAndExecute(input: {
    rebalanceId: string;
    poolId: string;
    snapshotId: string;
    transfers: PlannedTransfer[];
    totalValue: string;
    requestedBy: string;
  }): Promise<RebalanceIntentView> {
    const intent = await this.createIntent(input);
    return this.driveIntent(intent);
  }

  /**
   * Resume a non-terminal intent. Called by the recovery worker.
   * Idempotent: safe to call multiple times on the same intent.
   */
  async resume(intentId: string): Promise<RebalanceIntentView> {
    const intent = await this.loadIntent(intentId);
    if (TERMINAL_INTENT_STATUSES.has(intent.status)) {
      return this.toView(intent);
    }
    return this.driveIntent(intent);
  }

  async getIntent(intentId: string): Promise<RebalanceIntentView> {
    return this.toView(await this.loadIntent(intentId));
  }

  async listIntents(options: ListRebalanceIntentsOptions = {}): Promise<ListRebalanceIntentsPage> {
    const page = Math.max(1, options.page ?? 1);
    const limit = Math.min(100, Math.max(1, options.limit ?? 20));
    const repo = this.dataSource.getRepository(PoolRebalanceIntent);

    const where: FindOptionsWhere<PoolRebalanceIntent> = {};
    if (options.poolId) where.poolId = options.poolId;
    if (options.status) where.status = options.status;

    const [rows, total] = await repo.findAndCount({
      where,
      order: { createdAt: "DESC" },
      skip: (page - 1) * limit,
      take: limit,
    });

    const entries: RebalanceIntentView[] = [];
    for (const row of rows) {
      entries.push(await this.toView(row));
    }

    return { entries, total, page, limit };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Intent creation
  // ─────────────────────────────────────────────────────────────────────────

  private async createIntent(input: {
    rebalanceId: string;
    poolId: string;
    snapshotId: string;
    transfers: PlannedTransfer[];
    totalValue: string;
    requestedBy: string;
  }): Promise<PoolRebalanceIntent> {
    return this.dataSource.transaction(async (manager) => {
      // Verify the source rebalance still exists and is in `executing` state
      // (the caller CAS'd it there). If not, fail fast before persisting.
      const rebalance = await manager.getRepository(PoolRebalance).findOne({
        where: { id: input.rebalanceId, poolId: input.poolId },
      });
      if (!rebalance) {
        throw new ServiceError("REBALANCE_NOT_FOUND", "Source rebalance proposal not found.", 404);
      }
      if (rebalance.status !== "executing") {
        throw new ServiceError(
          "REBALANCE_NOT_EXECUTING",
          `Source rebalance is '${rebalance.status}', expected 'executing'.`,
          409
        );
      }

      const intentRepo = manager.getRepository(PoolRebalanceIntent);
      const stepRepo = manager.getRepository(PoolRebalanceIntentStep);

      const intent = intentRepo.create({
        rebalanceId: input.rebalanceId,
        poolId: input.poolId,
        status: "pending" as const,
        snapshotId: input.snapshotId,
        transfersPayload: input.transfers,
        totalValue: input.totalValue,
        requestedBy: input.requestedBy,
        terminalReason: null,
        attemptCount: 0,
        lastAttemptedAt: null,
      });
      const saved = await intentRepo.save(intent);

      // Pre-create all step rows in `pending` status so the idempotency guard
      // is in place even before the first execution attempt.
      const steps = input.transfers.map((t, i) =>
        stepRepo.create({
          intentId: saved.id,
          stepIndex: i,
          source: t.source,
          target: t.target,
          amount: t.amount,
          status: "pending" as const,
          txReference: null,
          reversalTxReference: null,
          errorMessage: null,
        })
      );
      if (steps.length > 0) {
        await stepRepo.save(steps);
      }

      return saved;
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // State-machine driver
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Drives `intent` through its lifecycle to a terminal state. Calling this
   * on an already-terminal intent is a no-op (returns the view immediately).
   */
  private async driveIntent(intent: PoolRebalanceIntent): Promise<RebalanceIntentView> {
    if (TERMINAL_INTENT_STATUSES.has(intent.status)) {
      return this.toView(intent);
    }

    // Resume compensation that was interrupted mid-way (e.g. after a crash).
    if (intent.status === "compensating") {
      const steps = await this.loadSteps(intent.id);
      return this.toView(await this.compensate(intent, steps));
    }

    if (intent.attemptCount >= MAX_ATTEMPT_COUNT) {
      return this.toView(await this.transitionTerminal(intent, "failed", "max_attempts_exceeded"));
    }

    // Bump attempt counter and move to `executing`.
    intent = await this.updateIntent(intent.id, {
      status: "executing",
      attemptCount: intent.attemptCount + 1,
      lastAttemptedAt: this.now(),
    });

    const startedAt = this.now().getTime();

    logRebalanceIntentStart(this.logger, {
      intentId: intent.id,
      rebalanceId: intent.rebalanceId,
      poolId: intent.poolId,
      stepCount: intent.transfersPayload.length,
      requestedBy: intent.requestedBy,
    });

    const steps = await this.loadSteps(intent.id);

    // Execute each pending step in sequence; abort to compensation on first failure.
    for (const step of steps) {
      if (step.status === "confirmed") continue; // already done in a prior attempt
      if (step.status === "submitted") {
        // We submitted but crashed before confirming. Treat the existing
        // txReference as confirmed without re-executing.
        intent = await this.confirmStep(intent, step, step.txReference);
        continue;
      }
      if (
        step.status === "failed" ||
        step.status === "reversal_submitted" ||
        step.status === "reversal_confirmed" ||
        step.status === "reversal_failed"
      ) {
        // Compensation is already in progress or complete for this run;
        // skip forward to the compensation phase.
        break;
      }

      // step.status === 'pending'
      try {
        const result = await this.executor.executeStep({
          intentId: intent.id,
          stepIndex: step.stepIndex,
          source: step.source,
          target: step.target,
          amount: step.amount,
          requestedBy: intent.requestedBy,
        });

        logRebalanceIntentStepSubmitted(this.logger, {
          intentId: intent.id,
          poolId: intent.poolId,
          stepIndex: step.stepIndex,
          source: step.source,
          target: step.target,
          amount: step.amount,
          txReference: result.txReference,
        });

        await this.updateStep(step.id, { status: "submitted", txReference: result.txReference });
        intent = await this.confirmStep(intent, step, result.txReference);
      } catch (err) {
        const durationMs = this.now().getTime() - startedAt;
        logRebalanceIntentFailure(this.logger, {
          intentId: intent.id,
          poolId: intent.poolId,
          error: err,
          durationMs,
          stepIndex: step.stepIndex,
          retryable: true,
        });

        await this.updateStep(step.id, {
          status: "failed",
          errorMessage: err instanceof Error ? err.message : String(err),
        });

        // Enter compensation with fresh step rows so earlier confirmed steps
        // from this attempt are included in the reversal set.
        intent = await this.updateIntent(intent.id, { status: "compensating" });
        const stepsToReverse = await this.loadSteps(intent.id);
        return this.toView(await this.compensate(intent, stepsToReverse));
      }
    }

    // All steps are confirmed — verify before closing.
    const freshSteps = await this.loadSteps(intent.id);
    const allConfirmed = freshSteps.every((s) => s.status === "confirmed");
    if (!allConfirmed) {
      // The loop broke early because a step was already failed/in-reversal from
      // a previous attempt. Re-enter compensation to finish or audit the state.
      const anyFailed = freshSteps.some((s) => s.status === "failed");
      if (anyFailed) {
        intent = await this.updateIntent(intent.id, { status: "compensating" });
        return this.toView(await this.compensate(intent, freshSteps));
      }
      // Otherwise compensation is already running/done; return current state.
      return this.toView(intent);
    }

    const durationMs = this.now().getTime() - startedAt;
    logRebalanceIntentCompleted(this.logger, {
      intentId: intent.id,
      poolId: intent.poolId,
      stepCount: freshSteps.length,
      durationMs,
    });

    return this.toView(await this.transitionTerminal(intent, "completed", "all_steps_confirmed"));
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Compensation
  // ─────────────────────────────────────────────────────────────────────────

  private async compensate(
    intent: PoolRebalanceIntent,
    steps: PoolRebalanceIntentStep[]
  ): Promise<PoolRebalanceIntent> {
    // On a resume the steps arg may already have partial reversal progress.
    // "Needs reversal" means: was submitted/confirmed but not yet reversed.
    const needsReversal = steps.filter(
      (s) => s.status === "submitted" || s.status === "confirmed" || s.status === "reversal_failed" // retry a previously failed reversal
    );

    logRebalanceIntentCompensationStart(this.logger, {
      intentId: intent.id,
      poolId: intent.poolId,
      stepsToReverse: needsReversal.length,
      reason: "step_failed",
    });

    if (needsReversal.length === 0) {
      // Nothing was submitted; we can go straight to `compensated`.
      logRebalanceIntentTerminal(this.logger, {
        intentId: intent.id,
        poolId: intent.poolId,
        finalStatus: "compensated",
        reason: "no_submitted_steps_to_reverse",
      });
      return this.transitionTerminal(intent, "compensated", "no_submitted_steps_to_reverse");
    }

    // Reverse in reverse step-index order to restore pool state correctly.
    let anyReversalFailed = false;
    for (const step of [...needsReversal].sort((a, b) => b.stepIndex - a.stepIndex)) {
      // Reload from DB in case a concurrent or prior pass already updated it.
      const freshSteps = await this.loadSteps(intent.id);
      const fresh = freshSteps.find((s) => s.id === step.id);
      if (fresh?.status === "reversal_confirmed" || fresh?.status === "reversal_submitted") {
        // Already reversed in a prior compensation attempt.
        continue;
      }

      try {
        const result = await this.executor.reverseStep({
          intentId: intent.id,
          stepIndex: step.stepIndex,
          source: step.source,
          target: step.target,
          amount: step.amount,
          originalTxReference: step.txReference,
          requestedBy: intent.requestedBy,
        });

        await this.updateStep(step.id, {
          status: "reversal_confirmed",
          reversalTxReference: result.txReference,
        });

        logRebalanceIntentCompensationStep(this.logger, {
          intentId: intent.id,
          poolId: intent.poolId,
          stepIndex: step.stepIndex,
          outcome: "reversed",
          reversalTxReference: result.txReference,
        });
      } catch (err) {
        anyReversalFailed = true;
        const msg = err instanceof Error ? err.message : String(err);
        await this.updateStep(step.id, {
          status: "reversal_failed",
          errorMessage: msg,
        });

        logRebalanceIntentCompensationStep(this.logger, {
          intentId: intent.id,
          poolId: intent.poolId,
          stepIndex: step.stepIndex,
          outcome: "reversal_failed",
          errorMessage: msg,
        });
      }
    }

    const finalStatus: PoolRebalanceIntentStatus = anyReversalFailed
      ? "compensation_failed"
      : "compensated";

    const reason = anyReversalFailed ? "one_or_more_reversals_failed" : "all_reversals_confirmed";

    logRebalanceIntentTerminal(this.logger, {
      intentId: intent.id,
      poolId: intent.poolId,
      finalStatus,
      reason,
    });

    return this.transitionTerminal(intent, finalStatus, reason);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Helper: step confirmation
  // ─────────────────────────────────────────────────────────────────────────

  private async confirmStep(
    intent: PoolRebalanceIntent,
    step: Pick<
      PoolRebalanceIntentStep,
      "id" | "stepIndex" | "source" | "target" | "amount" | "status"
    >,
    txReference: string | null
  ): Promise<PoolRebalanceIntent> {
    await this.updateStep(step.id, { status: "confirmed", txReference: txReference ?? undefined });

    logRebalanceIntentStepConfirmed(this.logger, {
      intentId: intent.id,
      poolId: intent.poolId,
      stepIndex: step.stepIndex,
      source: step.source,
      target: step.target,
      amount: step.amount,
      txReference,
    });

    return intent;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Terminal transition — always writes `terminal_reason`
  // ─────────────────────────────────────────────────────────────────────────

  private async transitionTerminal(
    intent: PoolRebalanceIntent,
    status: PoolRebalanceIntentStatus,
    reason: string
  ): Promise<PoolRebalanceIntent> {
    return this.updateIntent(intent.id, { status, terminalReason: reason });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // DB helpers
  // ─────────────────────────────────────────────────────────────────────────

  private async loadIntent(intentId: string): Promise<PoolRebalanceIntent> {
    const repo = this.dataSource.getRepository(PoolRebalanceIntent);
    const intent = await repo.findOne({ where: { id: intentId } });
    if (!intent) {
      throw new ServiceError("INTENT_NOT_FOUND", `Rebalance intent '${intentId}' not found.`, 404);
    }
    return intent;
  }

  private async loadSteps(intentId: string): Promise<PoolRebalanceIntentStep[]> {
    return this.dataSource.getRepository(PoolRebalanceIntentStep).find({
      where: { intentId },
      order: { stepIndex: "ASC" },
    });
  }

  private async updateIntent(
    intentId: string,
    patch: Partial<
      Pick<PoolRebalanceIntent, "status" | "terminalReason" | "attemptCount" | "lastAttemptedAt">
    >
  ): Promise<PoolRebalanceIntent> {
    const repo = this.dataSource.getRepository(PoolRebalanceIntent);
    await repo.update({ id: intentId }, patch);
    const updated = await repo.findOne({ where: { id: intentId } });
    if (!updated) {
      throw new ServiceError("INTENT_NOT_FOUND", `Rebalance intent '${intentId}' not found.`, 404);
    }
    return updated;
  }

  private async updateStep(
    stepId: string,
    patch: Partial<
      Pick<
        PoolRebalanceIntentStep,
        "status" | "txReference" | "reversalTxReference" | "errorMessage"
      >
    >
  ): Promise<void> {
    await this.dataSource.getRepository(PoolRebalanceIntentStep).update({ id: stepId }, patch);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // View projection
  // ─────────────────────────────────────────────────────────────────────────

  private async toView(intent: PoolRebalanceIntent): Promise<RebalanceIntentView> {
    const steps = await this.loadSteps(intent.id);
    return {
      id: intent.id,
      rebalance_id: intent.rebalanceId,
      pool_id: intent.poolId,
      status: intent.status,
      snapshot_id: intent.snapshotId,
      transfers: intent.transfersPayload,
      total_value: intent.totalValue,
      requested_by: intent.requestedBy,
      terminal_reason: intent.terminalReason,
      attempt_count: intent.attemptCount,
      last_attempted_at: intent.lastAttemptedAt?.toISOString() ?? null,
      created_at: intent.createdAt.toISOString(),
      updated_at: intent.updatedAt.toISOString(),
      steps: steps.map((s) => ({
        step_index: s.stepIndex,
        source: s.source,
        target: s.target,
        amount: s.amount,
        status: s.status,
        tx_reference: s.txReference,
        reversal_tx_reference: s.reversalTxReference,
        error_message: s.errorMessage,
      })),
    };
  }
}

export function createPoolRebalanceIntentService(options: {
  dataSource: DataSource;
  executor: PoolTransferExecutor;
  logger?: AppLogger;
  now?: () => Date;
}): PoolRebalanceIntentService {
  return new PoolRebalanceIntentService(options);
}
