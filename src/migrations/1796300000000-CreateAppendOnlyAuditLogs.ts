import type { MigrationInterface, QueryRunner } from "typeorm";

export class CreateAppendOnlyAuditLogs1796300000000 implements MigrationInterface {
  name = "CreateAppendOnlyAuditLogs1796300000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "audit_logs" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "actor" varchar(255) NOT NULL,
        "action" varchar(128) NOT NULL,
        "resource" varchar(512) NOT NULL,
        "before" jsonb,
        "after" jsonb,
        "prev_hash" varchar(64),
        "hash" varchar(64) NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "idx_audit_logs_created_id" ON "audit_logs" ("created_at", "id")`
    );
    await queryRunner.query(`REVOKE UPDATE, DELETE ON TABLE "audit_logs" FROM PUBLIC`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_audit_logs_created_id"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "audit_logs"`);
  }
}
