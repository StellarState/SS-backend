import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

@Entity("webhook_delivery_claims")
@Index("uq_webhook_delivery_claims_subscription_event", ["subscriptionId", "eventId"], {
  unique: true,
})
export class WebhookDeliveryClaim {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ name: "subscription_id", type: "uuid" })
  @Index("idx_webhook_delivery_claims_subscription_id")
  subscriptionId!: string;

  @Column({ name: "event_id", type: "varchar", length: 200, nullable: true })
  @Index("idx_webhook_delivery_claims_event_id")
  eventId!: string | null;

  @Column({ name: "claimed_at", type: "timestamptz" })
  claimedAt!: Date;

  @Column({ name: "expires_at", type: "timestamptz", nullable: true })
  expiresAt!: Date | null;

  @Column({ name: "owner", type: "varchar", length: 128 })
  owner!: string;

  @Column({ type: "boolean", default: false })
  completed!: boolean;

  @Column({ name: "completed_at", type: "timestamptz", nullable: true })
  completedAt!: Date | null;

  @CreateDateColumn({ name: "created_at", type: "timestamptz" })
  createdAt!: Date;
}
