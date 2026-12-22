import { AddBenchmarkMethodologyVersioning1797600000000 } from "../../src/migrations/1797600000000-AddBenchmarkMethodologyVersioning";
import { computeSnapshotHash } from "../../src/lib/benchmark-methodology";

/** Issue #893 — schema changes and the legacy snapshot backfill. */
describe("AddBenchmarkMethodologyVersioning1797600000000", () => {
  const legacyRow = {
    id: "bench-1",
    sector: "logistics",
    avg_yield: "6.50",
    avg_days_to_settle: "45.00",
    default_rate: "2.10",
    sample_count: 12,
    last_event_id: "evt-1",
  };

  function runner(rows = [legacyRow]) {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const query = jest.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (/SELECT "id", "sector"/.test(sql)) return rows;
      if (/INSERT INTO "sector_benchmark_snapshots"/.test(sql)) return [{ id: "snap-1" }];
      return undefined;
    });
    return { queryRunner: { query } as never, calls };
  }

  it("makes current values unique per sector and formula version", async () => {
    const { queryRunner, calls } = runner([]);
    await new AddBenchmarkMethodologyVersioning1797600000000().up(queryRunner);
    const sql = calls.map((c) => c.sql).join("\n");

    expect(sql).toMatch(
      /ADD COLUMN "formula_version" character varying\(16\) NOT NULL DEFAULT '0'/
    );
    expect(sql).toMatch(
      /ADD COLUMN "method" character varying\(64\) NOT NULL DEFAULT 'legacy_unversioned'/
    );
    expect(sql).toMatch(/ADD COLUMN "dataset_cutoff" TIMESTAMPTZ/);
    expect(sql).toMatch(/DROP INDEX IF EXISTS "idx_sector_benchmarks_sector"\s/);
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX "idx_sector_benchmarks_sector_formula"\s+ON "sector_benchmarks" \("sector", "formula_version"\)/
    );
  });

  it("creates an append-only snapshot table", async () => {
    const { queryRunner, calls } = runner([]);
    await new AddBenchmarkMethodologyVersioning1797600000000().up(queryRunner);
    const sql = calls.map((c) => c.sql).join("\n");

    expect(sql).toMatch(/CREATE TABLE "sector_benchmark_snapshots"/);
    expect(sql).toMatch(/"input_count" integer NOT NULL/);
    expect(sql).toMatch(/CREATE UNIQUE INDEX "uq_sector_benchmark_snapshots_source_event"/);
    expect(sql).toMatch(/BEFORE UPDATE ON "sector_benchmark_snapshots"/);
    expect(sql).toMatch(/RAISE EXCEPTION 'sector_benchmark_snapshots rows are immutable'/);
  });

  it("backfills one hashed legacy snapshot per existing benchmark", async () => {
    const { queryRunner, calls } = runner();
    await new AddBenchmarkMethodologyVersioning1797600000000().up(queryRunner);

    const insert = calls.find((c) => /INSERT INTO "sector_benchmark_snapshots"/.test(c.sql));
    expect(insert?.params).toEqual([
      "logistics",
      "legacy_unversioned",
      "0",
      12,
      "6.50",
      "45.00",
      "2.10",
      "evt-1",
      computeSnapshotHash({
        sector: "logistics",
        formulaVersion: "0",
        method: "legacy_unversioned",
        datasetCutoff: null,
        inputCount: 12,
        avgYield: "6.50",
        avgDaysToSettle: "45.00",
        defaultRate: "2.10",
        sourceEventId: "evt-1",
      }),
    ]);
    const link = calls.find((c) => /UPDATE "sector_benchmarks" SET "snapshot_id"/.test(c.sql));
    expect(link?.params).toEqual(["snap-1", "bench-1"]);
  });

  it("reverts to one row per sector, keeping the highest formula version", async () => {
    const { queryRunner, calls } = runner([]);
    await new AddBenchmarkMethodologyVersioning1797600000000().down(queryRunner);
    const sql = calls.map((c) => c.sql);

    const dedupe = sql.findIndex((s) => /DELETE FROM "sector_benchmarks" b/.test(s));
    const unique = sql.findIndex((s) =>
      /CREATE UNIQUE INDEX "idx_sector_benchmarks_sector" ON/.test(s)
    );
    expect(sql[0]).toMatch(/DROP TABLE "sector_benchmark_snapshots"/);
    expect(dedupe).toBeGreaterThan(-1);
    expect(unique).toBeGreaterThan(dedupe);
  });
});
