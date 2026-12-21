import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

export type DividendCycleFreezeAction = "frozen" | "thawed";

/**
 * Issue #898 — append-only freeze/thaw history of a dividend cycle. The latest
 * row (highest `sequence`) is the cycle's current state; no rows means thawed.
 * The unique sequence makes two concurrent transitions impossible to both land.
 */
@Entity("dividend_cycle_freeze_events")
@Index("uq_dividend_cycle_freeze_seq", ["contractId", "cycleId", "sequence"], { unique: true })
export class DividendCycleFreeze {
  @PrimaryGeneratedColumn("uuid") id!: string;
  @Column({ name: "contract_id", type: "varchar", length: 128 }) contractId!: string;
  @Column({ name: "cycle_id", type: "varchar", length: 128 }) cycleId!: string;
  @Column({ type: "integer" }) sequence!: number;
  @Column({ type: "varchar", length: 16 }) action!: DividendCycleFreezeAction;
  @Column({ name: "actor_user_id", type: "uuid" }) actorUserId!: string;
  @Column({ type: "text" }) reason!: string;
  @CreateDateColumn({ name: "created_at", type: "timestamptz" }) createdAt!: Date;
}
