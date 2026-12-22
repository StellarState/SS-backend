import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from "typeorm";

/**
 * Durable intent status for atomic pool rebalances (issue #901).
 *
 * State machine:
 *
 *   pending
 *     → executing     (steps are being submitted to the pool contract)
 *       → completed   (all steps confirmed)
 *       → compensating (at least one step failed; rolling back submitted steps)
 *         → compensated  (all submitted steps have been reversed)
 *         → compensation_failed (reversal could not complete; needs manual review)
 *     → failed        (validation error before any step was submitted)
 */
export type PoolRebalanceIntentStatus =
  | "pending"
  | "executing"
  | "completed"
  | "compensating"
  | "compensated"
  | "compensation_failed"
  | "failed";

/** All statuses that are terminal: no further automatic transitions will occur. */
export const TERMINAL_INTENT_STATUSES = new Set<PoolRebalanceIntentStatus>([
  "completed",
  "compensated",
  "compensation_failed",
  "failed",
]);

@Entity("pool_rebalance_intents")
@Index("idx_pool_rebalance_intents_rebalance_id", ["rebalanceId"])
@Index("idx_pool_rebalance_intents_status", ["status"])
export class PoolRebalanceIntent {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  /**
   * FK into pool_rebalances. Not a TypeORM relation because the intent must
   * survive even if the source proposal is deleted for archival purposes.
   */
  @Column({ name: "rebalance_id", type: "uuid" })
  rebalanceId!: string;

  @Column({ name: "pool_id", type: "varchar", length: 64 })
  @Index("idx_pool_rebalance_intents_pool_id")
  poolId!: string;

  @Column({ type: "varchar", length: 32 })
  status!: PoolRebalanceIntentStatus;

  /**
   * Snapshot ID reviewed by the operator before submitting. Stored so that
   * the recovery worker can verify nothing changed between the dry-run review
   * and the resume tick.
   */
  @Column({ name: "snapshot_id", type: "varchar", length: 64 })
  snapshotId!: string;

  /**
   * Serialised array of `{source, target, amount}` transfers approved at
   * intent creation time. Immutable after creation; steps reference these by
   * position index.
   */
  @Column({ name: "transfers_payload", type: "jsonb" })
  transfersPayload!: Array<{ source: string; target: string; amount: string }>;

  @Column({ name: "total_value", type: "varchar", length: 40 })
  totalValue!: string;

  @Column({ name: "requested_by", type: "varchar", length: 128 })
  requestedBy!: string;

  /** Free-form outcome note written by the service on terminal transitions. */
  @Column({ name: "terminal_reason", type: "text", nullable: true })
  terminalReason!: string | null;

  /** Incremented on each retry cycle so the recovery worker can detect runaway retries. */
  @Column({ name: "attempt_count", type: "int", default: 0 })
  attemptCount!: number;

  @Column({ name: "last_attempted_at", type: "timestamptz", nullable: true })
  lastAttemptedAt!: Date | null;

  @CreateDateColumn({ name: "created_at" })
  createdAt!: Date;

  @UpdateDateColumn({ name: "updated_at" })
  updatedAt!: Date;
}
