/**
 * Structured audit-log helpers for key merge proposal expiry (issue #903).
 *
 * Every expiry transition goes through logKeyMergeProposalExpired so the
 * five audit fields — proposal, key, reason, deadline that passed, and when
 * the worker ran — are always present and consistently named.
 */
import type { AppLogger } from "../observability/logger";

export interface KeyMergeProposalExpiredInput {
  proposalId: string;
  keyId: string;
  /** Which deadline triggered expiry: the backend `expires_at` or the on-chain `voting_deadline`. */
  deadlineKind: "proposal_timeout" | "voting_deadline";
  /** The deadline timestamp that was exceeded. */
  deadlineAt: Date;
  /** When the worker ran the transition. */
  expiredAt: Date;
}

export interface KeyMergeExpirySkippedInput {
  proposalId: string;
  keyId: string;
  reason: "already_non_pending" | "execution_event_received" | "concurrent_update";
}

export interface KeyMergeExpirySweepInput {
  batchSize: number;
  expired: number;
  skipped: number;
  errors: number;
  durationMs: number;
}

/**
 * Written once per proposal that the expiry worker transitions to `expired`.
 * This is the primary audit trail entry — durable proof the transition
 * happened, why, and when.
 */
export function logKeyMergeProposalExpired(
  logger: AppLogger,
  input: KeyMergeProposalExpiredInput
): void {
  logger.info("Key merge proposal expired.", {
    event: "key_merge_proposal_expired",
    proposal_id: input.proposalId,
    key_id: input.keyId,
    deadline_kind: input.deadlineKind,
    deadline_at: input.deadlineAt.toISOString(),
    expired_at: input.expiredAt.toISOString(),
  });
}

/**
 * Written when the worker finds a proposal that looked eligible but was
 * already non-pending or concurrently updated. Not an error — just an audit
 * note that the proposal was considered and skipped.
 */
export function logKeyMergeExpirySkipped(
  logger: AppLogger,
  input: KeyMergeExpirySkippedInput
): void {
  logger.info("Key merge proposal expiry skipped.", {
    event: "key_merge_proposal_expiry_skipped",
    proposal_id: input.proposalId,
    key_id: input.keyId,
    reason: input.reason,
  });
}

/**
 * Written once per sweep tick with aggregate counts. Useful for SLO dashboards
 * and detecting stuck workers.
 */
export function logKeyMergeExpirySweep(
  logger: AppLogger,
  input: KeyMergeExpirySweepInput
): void {
  logger.info("Key merge proposal expiry sweep completed.", {
    event: "key_merge_expiry_sweep_completed",
    batch_size: input.batchSize,
    expired: input.expired,
    skipped: input.skipped,
    errors: input.errors,
    duration_ms: input.durationMs,
  });
}
