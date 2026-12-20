import { MigrationInterface, QueryRunner } from "typeorm";

export class AddInvestmentEligibilityEvidence1797597000000 implements MigrationInterface {
  name = "AddInvestmentEligibilityEvidence1797597000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "investments"
      ADD COLUMN IF NOT EXISTS "eligibility_policy_version" character varying(64),
      ADD COLUMN IF NOT EXISTS "eligibility_evidence" jsonb
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "investments"
      DROP COLUMN IF EXISTS "eligibility_evidence",
      DROP COLUMN IF EXISTS "eligibility_policy_version"
    `);
  }
}
