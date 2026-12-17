import { Column, CreateDateColumn, Entity, PrimaryColumn, PrimaryGeneratedColumn } from "typeorm";

@Entity("admin_ip_allowlist_revisions")
export class AdminIpAllowlistRevision {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "simple-json" })
  cidrs!: string[];

  @Column({ type: "varchar", length: 16 })
  action!: "initial" | "update" | "rollback";

  @Column({ name: "actor_id", type: "varchar", length: 128 })
  actorId!: string;

  @Column({ name: "rollback_of_revision_id", type: "uuid", nullable: true })
  rollbackOfRevisionId!: string | null;

  @Column({ name: "previous_revision_id", type: "uuid", nullable: true })
  previousRevisionId!: string | null;

  @CreateDateColumn({ name: "created_at", type: "timestamptz" })
  createdAt!: Date;
}

@Entity("admin_ip_allowlist_state")
export class AdminIpAllowlistState {
  @PrimaryColumn({ type: "integer" })
  id!: number;

  @Column({ name: "current_revision_id", type: "uuid" })
  currentRevisionId!: string;
}
