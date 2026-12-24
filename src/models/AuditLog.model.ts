import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

@Entity("audit_logs")
@Index("idx_audit_logs_created_id", ["createdAt", "id"])
export class AuditLog {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "varchar", length: 255 })
  actor!: string;

  @Column({ type: "varchar", length: 128 })
  action!: string;

  @Column({ type: "varchar", length: 512 })
  resource!: string;

  @Column({ type: "jsonb", nullable: true })
  before!: unknown | null;

  @Column({ type: "jsonb", nullable: true })
  after!: unknown | null;

  @Column({ name: "prev_hash", type: "varchar", length: 64, nullable: true })
  prevHash!: string | null;

  @Column({ type: "varchar", length: 64 })
  hash!: string;

  @CreateDateColumn({ name: "created_at", type: "timestamptz" })
  createdAt!: Date;
}
