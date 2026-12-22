import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from "typeorm";

/**
 * Per-transfer step within a pool rebalance intent (issue #901).
 *
 * Each step is created before the corresponding contract call is attempted,
 * so a row with status `submitted` or `confirmed` acts as an idempotency
 * marker: the recovery worker will not re-submit that transfer.
 *
 * Compensation mirrors the same structure: `reversal_submitted` →
 * `reversal_confirmed` or `reversal_failed`.
 */
export type PoolRebalanceIntentStepStatus =
  | "pending"
  | "submitted"
  | "confirmed"
  | "failed"
  | "reversal_submitted"
  | "reversal_confirmed"
  | "reversal_failed";

@Entity("pool_rebalance_intent_steps")
@Index("idx_pris_intent_id", ["intentId"])
@Index("idx_pris_intent_index", ["intentId", "stepIndex"], { unique: true })
export class PoolRebalanceIntentStep {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ name: "intent_id", type: "uuid" })
  intentId!: string;

  /**
   * Zero-based position of this transfer within `PoolRebalanceIntent.transfersPayload`.
   * Stable across retries; used for idempotency checks.
   */
  @Column({ name: "step_index", type: "int" })
  stepIndex!: number;

  @Column({ name: "source", type: "varchar", length: 128 })
  source!: string;

  @Column({ name: "target", type: "varchar", length: 128 })
  target!: string;

  /** Amount in pool's smallest unit as a string to avoid bigint serialisation issues. */
  @Column({ name: "amount", type: "varchar", length: 40 })
  amount!: string;

  @Column({ type: "varchar", length: 32 })
  status!: PoolRebalanceIntentStepStatus;

  /** Transaction reference returned by the executor (hash, sequence, etc.). */
  @Column({ name: "tx_reference", type: "varchar", length: 256, nullable: true })
  txReference!: string | null;

  /** Transaction reference for the compensation/reversal step. */
  @Column({ name: "reversal_tx_reference", type: "varchar", length: 256, nullable: true })
  reversalTxReference!: string | null;

  /** Error message captured when the step or its reversal fails. */
  @Column({ name: "error_message", type: "text", nullable: true })
  errorMessage!: string | null;

  @CreateDateColumn({ name: "created_at" })
  createdAt!: Date;

  @UpdateDateColumn({ name: "updated_at" })
  updatedAt!: Date;
}
