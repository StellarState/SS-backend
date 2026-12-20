import { MigrationInterface, QueryRunner } from "typeorm";

export class AddStellarFundingMemos1797596500000 implements MigrationInterface {
  name = "AddStellarFundingMemos1797596500000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "investments"
      ADD COLUMN "stellar_memo_type" character varying(8),
      ADD COLUMN "stellar_memo" character varying(64)
    `);
    await queryRunner.query(`
      ALTER TABLE "transactions"
      ADD COLUMN "stellar_memo_type" character varying(8),
      ADD COLUMN "stellar_memo" character varying(64)
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "uq_investments_stellar_memo"
      ON "investments" ("stellar_memo")
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "uq_transactions_stellar_memo"
      ON "transactions" ("stellar_memo")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."uq_transactions_stellar_memo"`);
    await queryRunner.query(`DROP INDEX "public"."uq_investments_stellar_memo"`);
    await queryRunner.query(`ALTER TABLE "transactions" DROP COLUMN "stellar_memo"`);
    await queryRunner.query(`ALTER TABLE "transactions" DROP COLUMN "stellar_memo_type"`);
    await queryRunner.query(`ALTER TABLE "investments" DROP COLUMN "stellar_memo"`);
    await queryRunner.query(`ALTER TABLE "investments" DROP COLUMN "stellar_memo_type"`);
  }
}
