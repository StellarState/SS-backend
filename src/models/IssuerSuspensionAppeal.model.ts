import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";

export type SuspensionAppealStatus = "pending" | "under_review" | "approved" | "rejected";

export const OPEN_APPEAL_STATUSES: SuspensionAppealStatus[] = ["pending", "under_review"];

/**
 * Issue #891 — a suspended issuer's request to lift the suspension. The
 * suspension stays in force until an admin approves the appeal; at most one
 * appeal per user may be open at a time.
 */
@Entity("issuer_suspension_appeals")
@Index("uq_issuer_suspension_appeals_open", ["userId"], {
  unique: true,
  where: "status IN ('pending', 'under_review')",
})
@Index("idx_issuer_suspension_appeals_status_created", ["status", "createdAt"])
export class IssuerSuspensionAppeal {
  @PrimaryGeneratedColumn("uuid") id!: string;
  @Column({ name: "user_id", type: "uuid" }) userId!: string;
  @Column({ type: "varchar", length: 20, default: "pending" }) status!: SuspensionAppealStatus;
  @Column({ type: "text" }) reason!: string;
  /** Supporting evidence: free text and/or links to uploaded documents. */
  @Column({ type: "text" }) evidence!: string;
  @Column({ name: "reviewer_user_id", type: "uuid", nullable: true }) reviewerUserId!:
    | string
    | null;
  @Column({ name: "decision_reason", type: "text", nullable: true }) decisionReason!: string | null;
  @Column({ name: "decided_at", type: "timestamptz", nullable: true }) decidedAt!: Date | null;
  @CreateDateColumn({ name: "created_at", type: "timestamptz" }) createdAt!: Date;
  @UpdateDateColumn({ name: "updated_at", type: "timestamptz" }) updatedAt!: Date;
}
