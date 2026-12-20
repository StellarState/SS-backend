import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
  ManyToOne,
  OneToMany,
  JoinColumn,
  Index,
  VersionColumn,
} from "typeorm";
import { InvestmentStatus } from "../types/enums";
import type { StellarMemoType } from "../utils/stellar-memo";
import type { InvestmentEligibilityEvidence } from "../lib/eligibility-evidence";
import type { User } from "./User.model";
import type { Invoice } from "./Invoice.model";

@Entity("investments")
@Index("uq_investments_invoice_wallet_block", ["invoiceId", "investorWallet", "fundingBlock"], {
  unique: true,
})
@Index("uq_investments_stellar_memo", ["stellarMemo"], { unique: true })
export class Investment {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ name: "invoice_id", type: "uuid" })
  @Index("idx_investments_invoice_id")
  invoiceId!: string;

  @Column({ name: "investor_id", type: "uuid" })
  @Index("idx_investments_investor_id")
  investorId!: string;

  @Column({ name: "investment_amount", type: "decimal", precision: 18, scale: 4 })
  investmentAmount!: string;

  @Column({ name: "expected_return", type: "decimal", precision: 18, scale: 4 })
  expectedReturn!: string;

  @Column({ name: "actual_return", type: "decimal", precision: 18, scale: 4, nullable: true })
  actualReturn!: string | null;

  @Column({
    type: "enum",
    enum: InvestmentStatus,
    default: InvestmentStatus.PENDING,
  })
  @Index("idx_investments_status")
  status!: InvestmentStatus;

  /** Stellar address the investment was made from. */
  @Column({ name: "investor_wallet", type: "varchar", length: 56, nullable: true })
  investorWallet?: string | null;

  /**
   * Ledger the investment belongs to; with investorWallet it makes a
   * duplicate submission within one block a unique-index violation.
   * bigint columns are returned as strings.
   */
  @Column({ name: "funding_block", type: "bigint", nullable: true })
  fundingBlock?: string | null;

  @Column({ name: "transaction_hash", type: "varchar", length: 64, nullable: true })
  transactionHash!: string | null;

  @Column({ name: "stellar_operation_index", type: "integer", nullable: true })
  stellarOperationIndex!: number | null;

  @Column({ name: "stellar_memo_type", type: "varchar", length: 8, nullable: true })
  stellarMemoType!: StellarMemoType | null;

  @Column({ name: "stellar_memo", type: "varchar", length: 64, nullable: true })
  stellarMemo!: string | null;

  /** Policy version evaluated when gating this investment commitment (#1018). */
  @Column({
    name: "eligibility_policy_version",
    type: "varchar",
    length: 64,
    nullable: true,
    select: false,
  })
  eligibilityPolicyVersion?: string | null;

  /**
   * Privacy-minimized snapshot of accreditation, suitability, and risk inputs
   * at investment creation time. Hidden from default SELECTs (`select: false`)
   * so only authorized audit workflows read it (#1018).
   */
  @Column({
    name: "eligibility_evidence",
    type: "json",
    nullable: true,
    select: false,
  })
  eligibilityEvidence?: InvestmentEligibilityEvidence | null;

  @CreateDateColumn({ name: "created_at" })
  createdAt!: Date;

  @UpdateDateColumn({ name: "updated_at" })
  updatedAt!: Date;

  @DeleteDateColumn({ name: "deleted_at" })
  deletedAt!: Date | null;

  @VersionColumn()
  version!: number;

  @ManyToOne("Invoice", "investments", { onDelete: "CASCADE" })
  @JoinColumn({ name: "invoice_id" })
  invoice!: Invoice;

  @ManyToOne("User", "investments", { onDelete: "CASCADE" })
  @JoinColumn({ name: "investor_id" })
  investor!: User;

  @OneToMany("Transaction", "investment")
  transactions?: import("./Transaction.model").Transaction[];

  investorReturns?: import("./InvestorReturn.model").InvestorReturn[];
}
