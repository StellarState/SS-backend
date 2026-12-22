import { MigrationInterface, QueryRunner } from "typeorm";

/** Issue #894 — records which approved payout address version a payout is bound to. */
export class AddPayoutAttemptAddressBinding1797600000001 implements MigrationInterface {
  name = "AddPayoutAttemptAddressBinding1797600000001";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "payout_attempts"
      ADD COLUMN "payout_address_id" uuid,
      ADD COLUMN "payout_address" character varying(56),
      ADD COLUMN "payout_address_version" integer
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "payout_attempts"
      DROP COLUMN "payout_address_version",
      DROP COLUMN "payout_address",
      DROP COLUMN "payout_address_id"
    `);
  }
}
