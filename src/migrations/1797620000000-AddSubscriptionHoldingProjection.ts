import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Issue #895 — key_subscriptions records which holding event its balance came
 * from, so out-of-order or concurrent projections converge on the newest one.
 */
export class AddSubscriptionHoldingProjection1797620000000 implements MigrationInterface {
  name = "AddSubscriptionHoldingProjection1797620000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "key_subscriptions"
        ADD COLUMN "holding_ledger" integer,
        ADD COLUMN "holding_event_id" character varying(128),
        ADD COLUMN "holding_updated_at" TIMESTAMPTZ
    `);
    await queryRunner.query(`
      ALTER TABLE "key_subscriptions"
        ADD CONSTRAINT "CHK_key_subscriptions_holding_position"
          CHECK (("holding_ledger" IS NULL) = ("holding_event_id" IS NULL))
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "key_subscriptions"
        DROP CONSTRAINT IF EXISTS "CHK_key_subscriptions_holding_position",
        DROP COLUMN "holding_updated_at",
        DROP COLUMN "holding_event_id",
        DROP COLUMN "holding_ledger"
    `);
  }
}
