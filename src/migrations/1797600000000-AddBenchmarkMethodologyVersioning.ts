import { MigrationInterface, QueryRunner } from "typeorm";
import { computeSnapshotHash } from "../lib/benchmark-methodology";

/**
 * Issue #893 — benchmark methodology versioning.
 *
 * - sector_benchmarks gains method, formula_version, dataset_cutoff and
 *   snapshot_id; its uniqueness moves from (sector) to (sector,
 *   formula_version) so values from different formulas live in separate rows.
 * - sector_benchmark_snapshots is an append-only log of every published
 *   value with its methodology and a content hash. A trigger rejects UPDATEs
 *   so history cannot be rewritten in place.
 * - Existing rows become formula version 0 ("legacy_unversioned") and each
 *   gets a backfilled snapshot, so every published value is traceable.
 */
export class AddBenchmarkMethodologyVersioning1797600000000 implements MigrationInterface {
  name = "AddBenchmarkMethodologyVersioning1797600000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "sector_benchmarks"
        ADD COLUMN "method" character varying(64) NOT NULL DEFAULT 'legacy_unversioned',
        ADD COLUMN "formula_version" character varying(16) NOT NULL DEFAULT '0',
        ADD COLUMN "dataset_cutoff" TIMESTAMPTZ,
        ADD COLUMN "snapshot_id" uuid
    `);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_sector_benchmarks_sector"`);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "idx_sector_benchmarks_sector_formula"
        ON "sector_benchmarks" ("sector", "formula_version")
    `);

    await queryRunner.query(`
      CREATE TABLE "sector_benchmark_snapshots" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "sector" character varying(64) NOT NULL,
        "method" character varying(64) NOT NULL,
        "formula_version" character varying(16) NOT NULL,
        "dataset_cutoff" TIMESTAMPTZ,
        "input_count" integer NOT NULL,
        "avg_yield" decimal(5,2) NOT NULL,
        "avg_days_to_settle" decimal(8,2) NOT NULL,
        "default_rate" decimal(5,2) NOT NULL,
        "source_event_id" character varying(128),
        "previous_formula_version" character varying(16),
        "superseded" boolean NOT NULL DEFAULT false,
        "content_hash" character varying(64) NOT NULL,
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT "PK_sector_benchmark_snapshots" PRIMARY KEY ("id"),
        CONSTRAINT "CHK_sector_benchmark_snapshots_input_count" CHECK ("input_count" >= 0)
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "uq_sector_benchmark_snapshots_source_event"
        ON "sector_benchmark_snapshots" ("source_event_id")
    `);
    await queryRunner.query(`
      CREATE INDEX "idx_sector_benchmark_snapshots_sector_created"
        ON "sector_benchmark_snapshots" ("sector", "created_at")
    `);
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION "sector_benchmark_snapshots_immutable"() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'sector_benchmark_snapshots rows are immutable';
      END;
      $$ LANGUAGE plpgsql
    `);
    await queryRunner.query(`
      CREATE TRIGGER "trg_sector_benchmark_snapshots_immutable"
        BEFORE UPDATE ON "sector_benchmark_snapshots"
        FOR EACH ROW EXECUTE FUNCTION "sector_benchmark_snapshots_immutable"()
    `);

    // Backfill: one legacy snapshot per existing benchmark row.
    const rows: Array<{
      id: string;
      sector: string;
      avg_yield: string;
      avg_days_to_settle: string;
      default_rate: string;
      sample_count: number;
      last_event_id: string | null;
    }> = await queryRunner.query(`
      SELECT "id", "sector", "avg_yield"::text AS "avg_yield",
             "avg_days_to_settle"::text AS "avg_days_to_settle",
             "default_rate"::text AS "default_rate", "sample_count", "last_event_id"
        FROM "sector_benchmarks"
    `);
    for (const row of rows) {
      const content = {
        sector: row.sector,
        formulaVersion: "0",
        method: "legacy_unversioned",
        datasetCutoff: null,
        inputCount: Number(row.sample_count),
        avgYield: Number(row.avg_yield).toFixed(2),
        avgDaysToSettle: Number(row.avg_days_to_settle).toFixed(2),
        defaultRate: Number(row.default_rate).toFixed(2),
        sourceEventId: row.last_event_id,
      };
      const [snapshot]: Array<{ id: string }> = await queryRunner.query(
        `INSERT INTO "sector_benchmark_snapshots"
           ("sector", "method", "formula_version", "dataset_cutoff", "input_count",
            "avg_yield", "avg_days_to_settle", "default_rate", "source_event_id", "content_hash")
         VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9)
         RETURNING "id"`,
        [
          content.sector,
          content.method,
          content.formulaVersion,
          content.inputCount,
          content.avgYield,
          content.avgDaysToSettle,
          content.defaultRate,
          content.sourceEventId,
          computeSnapshotHash(content),
        ]
      );
      await queryRunner.query(`UPDATE "sector_benchmarks" SET "snapshot_id" = $1 WHERE "id" = $2`, [
        snapshot.id,
        row.id,
      ]);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "sector_benchmark_snapshots"`);
    await queryRunner.query(`DROP FUNCTION IF EXISTS "sector_benchmark_snapshots_immutable"()`);
    // The old schema allows one row per sector: keep the highest formula version.
    await queryRunner.query(`
      DELETE FROM "sector_benchmarks" b
       USING "sector_benchmarks" newer
       WHERE b."sector" = newer."sector"
         AND (CASE WHEN newer."formula_version" ~ '^[0-9]+$' THEN newer."formula_version"::int ELSE 0 END)
           > (CASE WHEN b."formula_version" ~ '^[0-9]+$' THEN b."formula_version"::int ELSE 0 END)
    `);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_sector_benchmarks_sector_formula"`);
    await queryRunner.query(`
      CREATE UNIQUE INDEX "idx_sector_benchmarks_sector" ON "sector_benchmarks" ("sector")
    `);
    await queryRunner.query(`
      ALTER TABLE "sector_benchmarks"
        DROP COLUMN "snapshot_id",
        DROP COLUMN "dataset_cutoff",
        DROP COLUMN "formula_version",
        DROP COLUMN "method"
    `);
  }
}
