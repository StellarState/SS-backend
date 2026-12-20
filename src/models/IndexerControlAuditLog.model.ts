import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

export type IndexerControlAction = "paused" | "resumed";

/**
 * Append-only audit trail of operator pause/resume actions on a Soroban
 * indexer backfill stream (#1013), keyed by the stream's checkpoint key.
 */
@Entity("indexer_control_audit_logs")
@Index("idx_indexer_control_audit_logs_key_created", ["checkpointKey", "createdAt"])
export class IndexerControlAuditLog {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ name: "checkpoint_key", type: "varchar", length: 255 })
  checkpointKey!: string;

  @Column({ name: "actor_id", type: "varchar", length: 128 })
  actorId!: string;

  @Column({ type: "varchar", length: 16 })
  action!: IndexerControlAction;

  @Column({ type: "text", nullable: true })
  reason!: string | null;

  @CreateDateColumn({ name: "created_at", type: "timestamptz" })
  createdAt!: Date;
}
