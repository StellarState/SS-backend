import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from "typeorm";
import type { SubscriptionState } from "../lib/subscription-grace-policy";

/**
 * Tracks a subscriber's key-based subscription for status and expiry notification dispatch.
 */
@Entity("key_subscriptions")
@Index("idx_key_subscriptions_wallet_key", ["wallet", "keyId"], { unique: true })
@Index("idx_key_subscriptions_status_expiry", ["status", "expiryDate"])
@Index("idx_key_subscriptions_status_grace_ends", ["status", "graceEndsAt"])
export class KeySubscription {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  /** Subscriber wallet address (Stellar G-address) */
  @Column({ name: "wallet", type: "varchar", length: 56 })
  @Index("idx_key_subscriptions_wallet")
  wallet!: string;

  /** Gated key identifier or Soroban contract address */
  @Column({ name: "key_id", type: "varchar", length: 128 })
  @Index("idx_key_subscriptions_key_id")
  keyId!: string;

  /** Human-readable key name (e.g. "VIP Access Pass") */
  @Column({ name: "key_name", type: "varchar", length: 255, nullable: true })
  keyName!: string | null;

  /** Minimum token holding required to keep the subscription active */
  @Column({ name: "min_holding", type: "decimal", precision: 30, scale: 7, default: "0" })
  minHolding!: string;

  /** Cached or last observed token balance of the subscriber */
  @Column({ name: "current_balance", type: "decimal", precision: 30, scale: 7, nullable: true })
  currentBalance!: string | null;

  /**
   * Position of the holding event that set `currentBalance` (issue #895).
   * A projection applies only when it is newer by (ledger, event id), so
   * concurrent or out-of-order holding updates converge on the latest one.
   */
  @Column({ name: "holding_ledger", type: "integer", nullable: true })
  holdingLedger!: number | null;

  @Column({ name: "holding_event_id", type: "varchar", length: 128, nullable: true })
  holdingEventId!: string | null;

  @Column({ name: "holding_updated_at", type: "timestamptz", nullable: true })
  holdingUpdatedAt!: Date | null;

  /** Ledger at which access lapses; null when subscription does not expire */
  @Column({ name: "expiry_ledger", type: "integer", nullable: true })
  expiryLedger!: number | null;

  /** Expiry timestamp if known / computed */
  @Column({ name: "expiry_date", type: "timestamptz", nullable: true })
  @Index("idx_key_subscriptions_expiry_date")
  expiryDate!: Date | null;

  /** Last notified cycle identifier (prevents duplicate notification in same cycle) */
  @Column({ name: "last_notified_cycle", type: "varchar", length: 255, nullable: true })
  lastNotifiedCycle!: string | null;

  /** Last notified window ("7d" or "24h") */
  @Column({ name: "last_notified_window", type: "varchar", length: 32, nullable: true })
  lastNotifiedWindow!: string | null;

  /** True while the subscription grants access (`active` or `grace`). */
  @Column({ name: "is_active", type: "boolean", default: true })
  isActive!: boolean;

  /** Grace-policy type (issue #896); selects the configured grace period. */
  @Column({ name: "subscription_type", type: "varchar", length: 64, default: "default" })
  subscriptionType!: string;

  /**
   * Lifecycle state (issue #896): `active` until the paid period lapses,
   * `grace` while the configured grace period runs, then `expired`
   * (terminal until renewed). Changed only together with `isActive`.
   */
  @Column({ type: "varchar", length: 16, default: "active" })
  status!: SubscriptionState;

  /** Fixed when grace starts: expiry date plus the type's grace period. */
  @Column({ name: "grace_ends_at", type: "timestamptz", nullable: true })
  graceEndsAt!: Date | null;

  @Column({ name: "expired_at", type: "timestamptz", nullable: true })
  expiredAt!: Date | null;

  @Column({ name: "status_changed_at", type: "timestamptz", nullable: true })
  statusChangedAt!: Date | null;

  @CreateDateColumn({ name: "created_at" })
  createdAt!: Date;

  @UpdateDateColumn({ name: "updated_at" })
  updatedAt!: Date;
}
