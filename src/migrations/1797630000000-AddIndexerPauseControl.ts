import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Issue #1013 — operator-controlled pause/resume for Soroban indexer
 * backfills, persisted on the checkpoint row so it survives restarts and is
 * visible to every replica, plus an append-only audit trail of who
 * paused/resumed each stream and why.
 */
export class AddIndexerPauseControl1797630000000 implements MigrationInterface {
  name = "AddIndexerPauseControl1797630000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "soroban_indexer_checkpoints"
        ADD COLUMN "paused_at" TIMESTAMPTZ,
        ADD COLUMN "paused_by" character varying(128),
        ADD COLUMN "pause_reason" text
    `);

    await queryRunner.query(`
      CREATE TABLE "indexer_control_audit_logs" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "checkpoint_key" character varying(255) NOT NULL,
        "actor_id" character varying(128) NOT NULL,
        "action" character varying(16) NOT NULL,
        "reason" text,
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX "idx_indexer_control_audit_logs_key_created"
        ON "indexer_control_audit_logs" ("checkpoint_key", "created_at")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "indexer_control_audit_logs"`);
    await queryRunner.query(`
      ALTER TABLE "soroban_indexer_checkpoints"
        DROP COLUMN IF EXISTS "pause_reason",
        DROP COLUMN IF EXISTS "paused_by",
        DROP COLUMN IF EXISTS "paused_at"
    `);
  }
}
