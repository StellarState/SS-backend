import type { MigrationInterface, QueryRunner } from "typeorm";

export class AddSorobanIndexerEventCursor1796300000000 implements MigrationInterface {
  name = "AddSorobanIndexerEventCursor1796300000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "soroban_indexer_checkpoints"
      ADD COLUMN IF NOT EXISTS "event_cursor" text
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "soroban_indexer_checkpoints" DROP COLUMN IF EXISTS "event_cursor"`,
    );
  }
}
