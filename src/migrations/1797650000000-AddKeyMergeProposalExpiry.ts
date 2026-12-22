import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Adds configurable backend expiry support to key_merge_proposals (issue #903).
 *
 * expires_at — the backend-computed deadline after which the expiry worker
 *   auto-transitions a still-pending proposal to `expired`. Null means the
 *   proposal has no backend deadline (relies solely on on-chain votingDeadline).
 *
 * expired_at — the timestamp when the expiry worker actually ran the
 *   transition; always null until expiry fires.
 */
export class AddKeyMergeProposalExpiry1797650000000 implements MigrationInterface {
  name = "AddKeyMergeProposalExpiry1797650000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "key_merge_proposals"
        ADD COLUMN IF NOT EXISTS "expires_at"  timestamptz,
        ADD COLUMN IF NOT EXISTS "expired_at"  timestamptz;
    `);

    // Partial index: only pending proposals need expiry sweeps.
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_kmp_expires_at_pending"
        ON "key_merge_proposals" ("expires_at")
        WHERE status = 'pending';
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_kmp_expires_at_pending";`);
    await queryRunner.query(`
      ALTER TABLE "key_merge_proposals"
        DROP COLUMN IF EXISTS "expired_at",
        DROP COLUMN IF EXISTS "expires_at";
    `);
  }
}
