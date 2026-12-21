/**
 * Structured log helpers for atomic pool rebalance intents (issue #901).
 *
 * Mirrors the shape of settlement-observability.ts so ops tooling can query
 * both pools of events with the same field names.
 */
import type { AppLogger } from "../observability/logger";

export interface RebalanceIntentStartInput {
  intentId: string;
  rebalanceId: string;
  poolId: string;
  stepCount: number;
  requestedBy: string;
}

export interface RebalanceIntentStepInput {
  intentId: string;
  poolId: string;
  stepIndex: number;
  source: string;
  target: string;
  amount: string;
  txReference?: string | null;
}

export interface RebalanceIntentFailureInput {
  intentId: string;
  poolId: string;
  error: unknown;
  durationMs?: number;
  stepIndex?: number;
  retryable?: boolean;
}

export interface RebalanceIntentCompensationInput {
  intentId: string;
  poolId: string;
  stepsToReverse: number;
  reason: string;
}

export interface RebalanceIntentCompensationStepInput {
  intentId: string;
  poolId: string;
  stepIndex: number;
  outcome: "reversed" | "reversal_failed";
  reversalTxReference?: string | null;
  errorMessage?: string | null;
}

export interface RebalanceIntentCompletedInput {
  intentId: string;
  poolId: string;
  stepCount: number;
  durationMs?: number;
}

export interface RebalanceIntentTerminalInput {
  intentId: string;
  poolId: string;
  finalStatus: string;
  reason: string;
  durationMs?: number;
}

export function logRebalanceIntentStart(
  logger: AppLogger,
  input: RebalanceIntentStartInput
): void {
  logger.info("Pool rebalance intent started.", {
    event: "pool_rebalance_intent_started",
    intent_id: input.intentId,
    rebalance_id: input.rebalanceId,
    pool_id: input.poolId,
    step_count: input.stepCount,
    requested_by: input.requestedBy,
  });
}

export function logRebalanceIntentStepSubmitted(
  logger: AppLogger,
  input: RebalanceIntentStepInput
): void {
  logger.info("Pool rebalance intent step submitted.", {
    event: "pool_rebalance_step_submitted",
    intent_id: input.intentId,
    pool_id: input.poolId,
    step_index: input.stepIndex,
    source: input.source,
    target: input.target,
    amount: input.amount,
    tx_reference: input.txReference ?? null,
  });
}

export function logRebalanceIntentStepConfirmed(
  logger: AppLogger,
  input: RebalanceIntentStepInput
): void {
  logger.info("Pool rebalance intent step confirmed.", {
    event: "pool_rebalance_step_confirmed",
    intent_id: input.intentId,
    pool_id: input.poolId,
    step_index: input.stepIndex,
    source: input.source,
    target: input.target,
    amount: input.amount,
    tx_reference: input.txReference ?? null,
  });
}

export function logRebalanceIntentFailure(
  logger: AppLogger,
  input: RebalanceIntentFailureInput
): void {
  const safeMessage =
    input.error instanceof Error ? input.error.message : String(input.error ?? "");
  logger.warn("Pool rebalance intent step failed.", {
    event: "pool_rebalance_intent_failed",
    intent_id: input.intentId,
    pool_id: input.poolId,
    step_index: input.stepIndex ?? null,
    retryable: Boolean(input.retryable),
    duration_ms: input.durationMs ?? null,
    error_reason: safeMessage,
  });
}

export function logRebalanceIntentCompensationStart(
  logger: AppLogger,
  input: RebalanceIntentCompensationInput
): void {
  logger.warn("Pool rebalance intent entering compensation.", {
    event: "pool_rebalance_compensation_started",
    intent_id: input.intentId,
    pool_id: input.poolId,
    steps_to_reverse: input.stepsToReverse,
    reason: input.reason,
  });
}

export function logRebalanceIntentCompensationStep(
  logger: AppLogger,
  input: RebalanceIntentCompensationStepInput
): void {
  const level = input.outcome === "reversed" ? "info" : "warn";
  logger[level](`Pool rebalance compensation step ${input.outcome}.`, {
    event: `pool_rebalance_compensation_step_${input.outcome}`,
    intent_id: input.intentId,
    pool_id: input.poolId,
    step_index: input.stepIndex,
    reversal_tx_reference: input.reversalTxReference ?? null,
    error_message: input.errorMessage ?? null,
  });
}

export function logRebalanceIntentCompleted(
  logger: AppLogger,
  input: RebalanceIntentCompletedInput
): void {
  logger.info("Pool rebalance intent completed.", {
    event: "pool_rebalance_intent_completed",
    intent_id: input.intentId,
    pool_id: input.poolId,
    step_count: input.stepCount,
    duration_ms: input.durationMs ?? null,
    completed_at: new Date().toISOString(),
  });
}

export function logRebalanceIntentTerminal(
  logger: AppLogger,
  input: RebalanceIntentTerminalInput
): void {
  const level =
    input.finalStatus === "completed" || input.finalStatus === "compensated" ? "info" : "warn";
  logger[level]("Pool rebalance intent reached terminal state.", {
    event: "pool_rebalance_intent_terminal",
    intent_id: input.intentId,
    pool_id: input.poolId,
    final_status: input.finalStatus,
    reason: input.reason,
    duration_ms: input.durationMs ?? null,
    terminal_at: new Date().toISOString(),
  });
}
