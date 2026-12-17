import type { MigrationInterface, QueryRunner } from "typeorm";

export class AddSorobanProjectionDispatchState1796400000000 implements MigrationInterface {
  name = "AddSorobanProjectionDispatchState1796400000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "soroban_event_logs"
      ADD COLUMN "completion_status" character varying(16) NOT NULL DEFAULT 'pending'
    `);
    await queryRunner.query(`
      UPDATE "soroban_event_logs"
      SET "completion_status" = 'complete'
      WHERE "processed" = true
    `);
    await queryRunner.query(`
      CREATE TABLE "soroban_event_handler_states" (
        "contract_id" character varying(56) NOT NULL,
        "event_id" character varying(255) NOT NULL,
        "handler_id" character varying(128) NOT NULL,
        "status" character varying(16) NOT NULL DEFAULT 'pending',
        "attempts" integer NOT NULL DEFAULT 0,
        "last_error" text,
        "completed_at" TIMESTAMP WITH TIME ZONE,
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_soroban_event_handler_states"
          PRIMARY KEY ("contract_id", "event_id", "handler_id")
      )
    `);
    await queryRunner.query(`
      CREATE INDEX "idx_soroban_event_handler_states_status"
      ON "soroban_event_handler_states" ("status", "updated_at")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."idx_soroban_event_handler_states_status"`);
    await queryRunner.query(`DROP TABLE "soroban_event_handler_states"`);
    await queryRunner.query(`ALTER TABLE "soroban_event_logs" DROP COLUMN "completion_status"`);
  }
}
