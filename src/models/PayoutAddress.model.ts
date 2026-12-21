import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";

export type PayoutAddressStatus = "pending" | "approved" | "revoked" | "expired";

/**
 * Issue #894 — versioned payout destination for an issuer or investor wallet.
 * A version becomes `approved` once it collects the configured number of
 * distinct admin approvals; approving a new version revokes the previous one.
 */
@Entity("payout_addresses")
@Index("uq_payout_addresses_owner_version", ["ownerWallet", "version"], { unique: true })
@Index("uq_payout_addresses_owner_approved", ["ownerWallet"], {
  unique: true,
  where: "status = 'approved'",
})
export class PayoutAddress {
  @PrimaryGeneratedColumn("uuid") id!: string;
  @Column({ name: "owner_user_id", type: "uuid" }) ownerUserId!: string;
  @Column({ name: "owner_wallet", type: "varchar", length: 56 }) ownerWallet!: string;
  @Column({ type: "varchar", length: 56 }) address!: string;
  @Column({ type: "integer" }) version!: number;
  @Column({ type: "varchar", length: 20, default: "pending" }) status!: PayoutAddressStatus;
  @Column({ name: "required_approvals", type: "integer" }) requiredApprovals!: number;
  /** Distinct admin user ids that approved this version. */
  @Column({ type: "simple-json" }) approvals!: string[];
  @Column({ name: "expires_at", type: "timestamptz" }) expiresAt!: Date;
  @Column({ name: "approved_at", type: "timestamptz", nullable: true }) approvedAt!: Date | null;
  @Column({ name: "revoked_at", type: "timestamptz", nullable: true }) revokedAt!: Date | null;
  @Column({ name: "status_reason", type: "text", nullable: true }) statusReason!: string | null;
  @CreateDateColumn({ name: "created_at", type: "timestamptz" }) createdAt!: Date;
  @UpdateDateColumn({ name: "updated_at", type: "timestamptz" }) updatedAt!: Date;
}
