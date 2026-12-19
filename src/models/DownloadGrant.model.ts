import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from "typeorm";

@Entity("download_grants")
@Index("idx_download_grants_subject_audience", ["subjectId", "audience"])
@Index("uq_download_grants_token_digest", ["tokenDigest"], { unique: true })
@Index("uq_download_grants_job_id", ["jobId"], { unique: true })
export class DownloadGrant {
  @PrimaryColumn({ type: "uuid" })
  id!: string;

  @Column({ name: "job_id", type: "uuid" })
  jobId!: string;

  @Column({ name: "subject_id", type: "varchar", length: 128 })
  subjectId!: string;

  @Column({ name: "audience", type: "varchar", length: 64 })
  audience!: string;

  @Column({ name: "resource_id", type: "varchar", length: 128 })
  resourceId!: string;

  @Column({ name: "token_digest", type: "varchar", length: 64 })
  tokenDigest!: string;

  @Column({ name: "expires_at", type: "timestamptz" })
  expiresAt!: Date;

  @Column({ name: "max_downloads", type: "integer" })
  maxDownloads!: number;

  @Column({ name: "download_count", type: "integer", default: 0 })
  downloadCount!: number;

  @Column({ name: "attempt_count", type: "integer", default: 0 })
  attemptCount!: number;

  @Column({ name: "revoked_at", type: "timestamptz", nullable: true })
  revokedAt!: Date | null;

  @Column({ name: "last_attempt_at", type: "timestamptz", nullable: true })
  lastAttemptAt!: Date | null;

  @CreateDateColumn({ name: "created_at", type: "timestamptz" })
  createdAt!: Date;
}
