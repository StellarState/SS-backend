import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Issue #896 — subscription grace periods.
 *
 * key_subscriptions gains an explicit lifecycle (active -> grace -> expired),
 * the grace-policy type, and the timestamps of each transition. Existing
 * inactive rows become `expired` so `status` and `is_active` agree from the
 * start; a CHECK constraint keeps them in agreement afterwards.
 */
export class AddSubscriptionGracePeriods1797610000000 implements MigrationInterface {
  name = "AddSubscriptionGracePeriods1797610000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "key_subscriptions"
        ADD COLUMN "subscription_type" character varying(64) NOT NULL DEFAULT 'default',
        ADD COLUMN "status" character varying(16) NOT NULL DEFAULT 'active',
        ADD COLUMN "grace_ends_at" TIMESTAMPTZ,
        ADD COLUMN "expired_at" TIMESTAMPTZ,
        ADD COLUMN "status_changed_at" TIMESTAMPTZ
    `);
    await queryRunner.query(`
      UPDATE "key_subscriptions"
         SET "status" = 'expired',
             "expired_at" = COALESCE("expiry_date", now()),
             "status_changed_at" = now()
       WHERE "is_active" = false
    `);
    await queryRunner.query(`
      ALTER TABLE "key_subscriptions"
        ADD CONSTRAINT "CHK_key_subscriptions_status"
          CHECK ("status" IN ('active', 'grace', 'expired')),
        ADD CONSTRAINT "CHK_key_subscriptions_status_access"
          CHECK (("status" = 'expired') = ("is_active" = false)),
        ADD CONSTRAINT "CHK_key_subscriptions_grace_ends"
          CHECK ("status" <> 'grace' OR "grace_ends_at" IS NOT NULL)
    `);
    await queryRunner.query(`
      CREATE INDEX "idx_key_subscriptions_status_expiry"
        ON "key_subscriptions" ("status", "expiry_date")
    `);
    await queryRunner.query(`
      CREATE INDEX "idx_key_subscriptions_status_grace_ends"
        ON "key_subscriptions" ("status", "grace_ends_at")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_key_subscriptions_status_grace_ends"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_key_subscriptions_status_expiry"`);
    await queryRunner.query(`
      ALTER TABLE "key_subscriptions"
        DROP CONSTRAINT IF EXISTS "CHK_key_subscriptions_grace_ends",
        DROP CONSTRAINT IF EXISTS "CHK_key_subscriptions_status_access",
        DROP CONSTRAINT IF EXISTS "CHK_key_subscriptions_status",
        DROP COLUMN "status_changed_at",
        DROP COLUMN "expired_at",
        DROP COLUMN "grace_ends_at",
        DROP COLUMN "status",
        DROP COLUMN "subscription_type"
    `);
  }
}
