import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Durable intent and step state for atomic pool rebalances (issue #901).
 *
 * pool_rebalance_intents  — one row per operator-initiated rebalance attempt.
 * pool_rebalance_intent_steps — one row per transfer; idempotency guard for
 *   contract submissions and reversals.
 */
export class CreatePoolRebalanceIntents1797640000000 implements MigrationInterface {
  name = "CreatePoolRebalanceIntents1797640000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "pool_rebalance_intents" (
        "id"                 uuid        NOT NULL DEFAULT gen_random_uuid(),
        "rebalance_id"       uuid        NOT NULL,
        "pool_id"            varchar(64) NOT NULL,
        "status"             varchar(32) NOT NULL,
        "snapshot_id"        varchar(64) NOT NULL,
        "transfers_payload"  jsonb       NOT NULL,
        "total_value"        varchar(40) NOT NULL,
        "requested_by"       varchar(128) NOT NULL,
        "terminal_reason"    text,
        "attempt_count"      int         NOT NULL DEFAULT 0,
        "last_attempted_at"  timestamptz,
        "created_at"         timestamptz NOT NULL DEFAULT now(),
        "updated_at"         timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_pool_rebalance_intents_id" PRIMARY KEY ("id")
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_pool_rebalance_intents_rebalance_id"
        ON "pool_rebalance_intents" ("rebalance_id");
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_pool_rebalance_intents_pool_id"
        ON "pool_rebalance_intents" ("pool_id");
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_pool_rebalance_intents_status"
        ON "pool_rebalance_intents" ("status");
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "pool_rebalance_intent_steps" (
        "id"                    uuid         NOT NULL DEFAULT gen_random_uuid(),
        "intent_id"             uuid         NOT NULL,
        "step_index"            int          NOT NULL,
        "source"                varchar(128) NOT NULL,
        "target"                varchar(128) NOT NULL,
        "amount"                varchar(40)  NOT NULL,
        "status"                varchar(32)  NOT NULL,
        "tx_reference"          varchar(256),
        "reversal_tx_reference" varchar(256),
        "error_message"         text,
        "created_at"            timestamptz  NOT NULL DEFAULT now(),
        "updated_at"            timestamptz  NOT NULL DEFAULT now(),
        CONSTRAINT "PK_pool_rebalance_intent_steps_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_pris_intent_id"
          FOREIGN KEY ("intent_id")
          REFERENCES "pool_rebalance_intents"("id") ON DELETE CASCADE
      );
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_pris_intent_id"
        ON "pool_rebalance_intent_steps" ("intent_id");
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "idx_pris_intent_index"
        ON "pool_rebalance_intent_steps" ("intent_id", "step_index");
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_pris_intent_index";`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_pris_intent_id";`);
    await queryRunner.query(`DROP TABLE IF EXISTS "pool_rebalance_intent_steps";`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_pool_rebalance_intents_status";`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_pool_rebalance_intents_pool_id";`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_pool_rebalance_intents_rebalance_id";`);
    await queryRunner.query(`DROP TABLE IF EXISTS "pool_rebalance_intents";`);
  }
}
