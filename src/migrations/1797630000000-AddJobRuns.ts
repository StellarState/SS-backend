import { MigrationInterface, QueryRunner } from "typeorm";

/** Issue #1056 — records the owner and last run of each scheduled job. */
export class AddJobRuns1797630000000 implements MigrationInterface {
  name = "AddJobRuns1797630000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "job_runs" (
        "job" character varying PRIMARY KEY,
        "owner" character varying NOT NULL,
        "last_run_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "job_runs"`);
  }
}
