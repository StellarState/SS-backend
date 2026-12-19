import { Column, Entity, Index, PrimaryColumn, UpdateDateColumn } from "typeorm";

export type SorobanProjectionStatus = "pending" | "completed" | "dead_letter";

@Entity("soroban_event_handler_states")
@Index("idx_soroban_event_handler_states_status", ["status", "updatedAt"])
export class SorobanEventProjectionState {
  @PrimaryColumn({ name: "contract_id", type: "varchar", length: 56 })
  contractId!: string;

  @PrimaryColumn({ name: "event_id", type: "varchar", length: 255 })
  eventId!: string;

  @PrimaryColumn({ name: "handler_id", type: "varchar", length: 128 })
  handlerId!: string;

  @Column({ type: "varchar", length: 16, default: "pending" })
  status!: SorobanProjectionStatus;

  @Column({ type: "integer", default: 0 })
  attempts!: number;

  @Column({ name: "last_error", type: "text", nullable: true })
  lastError!: string | null;

  @Column({ name: "completed_at", type: "timestamptz", nullable: true })
  completedAt!: Date | null;

  @UpdateDateColumn({ name: "updated_at", type: "timestamptz" })
  updatedAt!: Date;
}
