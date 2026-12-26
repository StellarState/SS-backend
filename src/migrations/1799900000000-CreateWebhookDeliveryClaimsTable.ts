import type { MigrationInterface, QueryRunner } from "typeorm";

export class CreateWebhookDeliveryClaimsTable1799900000000
  implements MigrationInterface
{
  name = "CreateWebhookDeliveryClaimsTable1799900000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "webhook_delivery_claims" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "subscription_id" uuid NOT NULL,
        "event_id" character varying(200),
        "claimed_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "expires_at" TIMESTAMPTZ,
        "owner" character varying(128) NOT NULL,
        "completed" boolean NOT NULL DEFAULT false,
        "completed_at" TIMESTAMPTZ,
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT "PK_webhook_delivery_claims" PRIMARY KEY ("id")
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_webhook_delivery_claims_subscription_event"
      ON "webhook_delivery_claims" ("subscription_id", "event_id")
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_webhook_delivery_claims_expires_at"
      ON "webhook_delivery_claims" ("expires_at")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "public"."uq_webhook_delivery_claims_subscription_event"`
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "public"."idx_webhook_delivery_claims_expires_at"`
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "webhook_delivery_claims"`);
  }
}
