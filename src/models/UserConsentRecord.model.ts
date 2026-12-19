import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from "typeorm";

/**
 * Append-only consent records for risky actions.
 * Issue #908 — tracks user consent with policy version and timestamp.
 */
@Entity("user_consent_records")
@Index("idx_consent_user_action", ["userId", "actionType"])
@Index("idx_consent_created", ["createdAt"])
export class UserConsentRecord {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  /** User who gave consent. */
  @Column({ name: "user_id", type: "uuid" })
  userId!: string;

  /** Type of risky action being consented to. */
  @Column({ name: "action_type", type: "varchar", length: 128 })
  actionType!: string;

  /** Policy version that was displayed. */
  @Column({ name: "policy_version", type: "varchar", length: 64 })
  policyVersion!: string;

  /** Timestamp when consent was given. */
  @CreateDateColumn({ name: "consented_at", type: "timestamptz" })
  consentedAt!: Date;

  @CreateDateColumn({ name: "created_at", type: "timestamptz" })
  createdAt!: Date;
}
