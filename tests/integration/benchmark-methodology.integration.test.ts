import "reflect-metadata";
import { DataSource } from "typeorm";
import { SectorBenchmark } from "../../src/models/SectorBenchmark.model";
import { SectorBenchmarkSnapshot } from "../../src/models/SectorBenchmarkSnapshot.model";
import { BenchmarkService } from "../../src/services/benchmark.service";
import { AddBenchmarkMethodologyVersioning1797600000000 } from "../../src/migrations/1797600000000-AddBenchmarkMethodologyVersioning";
import { logger } from "../../src/observability/logger";

/**
 * Issue #893 against real PostgreSQL (set DATABASE_URL; skipped without it,
 * like the other integration suites): the migration upgrades a pre-#893
 * table, backfills legacy snapshots, and the database refuses to rewrite
 * history.
 */
const databaseUrl = process.env.DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

describeWithDatabase("benchmark methodology versioning on PostgreSQL (issue #893)", () => {
  const SCHEMA = "benchmark_methodology_it";
  let dataSource: DataSource;

  beforeAll(async () => {
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    dataSource = new DataSource({
      type: "postgres",
      url: databaseUrl,
      schema: SCHEMA,
      entities: [SectorBenchmark, SectorBenchmarkSnapshot],
      synchronize: false,
      logging: false,
      // Every pooled connection, not just one, resolves tables in the test schema.
      extra: { options: `-c search_path=${SCHEMA},public` },
    });
    await dataSource.initialize();
    await dataSource.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await dataSource.query(`CREATE SCHEMA "${SCHEMA}"`);
    // The table as created by 1732000000000-AddContractEventIndexers.
    await dataSource.query(`
      CREATE TABLE "sector_benchmarks" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "sector" character varying(64) NOT NULL,
        "avg_yield" decimal(5,2) NOT NULL DEFAULT 0,
        "avg_days_to_settle" decimal(8,2) NOT NULL DEFAULT 0,
        "default_rate" decimal(5,2) NOT NULL DEFAULT 0,
        "sample_count" integer NOT NULL DEFAULT 0,
        "last_event_id" character varying(128),
        "created_at" TIMESTAMP NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "PK_sector_benchmarks" PRIMARY KEY ("id")
      );
      CREATE UNIQUE INDEX "idx_sector_benchmarks_sector" ON "sector_benchmarks" ("sector");
      INSERT INTO "sector_benchmarks" ("sector", "avg_yield", "avg_days_to_settle", "default_rate", "sample_count", "last_event_id")
      VALUES ('logistics', 6.5, 45, 2.1, 12, 'evt-legacy-1');
    `);
  }, 60_000);

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await dataSource.destroy();
    }
    jest.restoreAllMocks();
  });

  it("upgrades, backfills, versions and protects benchmark history", async () => {
    const queryRunner = dataSource.createQueryRunner();
    await new AddBenchmarkMethodologyVersioning1797600000000().up(queryRunner);
    await queryRunner.release();

    const service = new BenchmarkService(dataSource);

    // Backfilled legacy value is traceable and verifies.
    const legacy = await service.getSectorBenchmark("logistics");
    expect(legacy).toMatchObject({
      avgYield: "6.50",
      methodology: { formulaVersion: "0", method: "legacy_unversioned", inputCount: 12 },
    });
    const backfilled = await service.getSnapshot("logistics", legacy.methodology.snapshotId!);
    expect(backfilled.integrityVerified).toBe(true);

    // A versioned value is stored beside, not over, the legacy one.
    await service.ingestBenchmarkUpdated({
      sector: "logistics",
      avgYield: "6.125",
      avgDaysToSettle: "38.5",
      defaultRate: "1.25",
      formulaVersion: "1",
      datasetCutoff: "2026-11-30T23:59:59.000Z",
      inputCount: 40,
      eventId: "evt-v1-1",
    });
    expect((await service.getSectorBenchmark("logistics")).methodology.formulaVersion).toBe("1");
    expect((await service.getSectorBenchmark("logistics", "0")).avgYield).toBe("6.50");

    const { entries } = await service.listSnapshots("logistics");
    expect(entries.every((entry) => entry.integrityVerified)).toBe(true);
    expect(entries.find((e) => e.sourceEventId === "evt-v1-1")).toMatchObject({
      avgYield: "6.13",
      previousFormulaVersion: "0",
      contentHash: "db32fbb1d31b982c39838f3cc735513ed1c5a7a0b7fedb37c5ed32c58e279397",
    });

    // History cannot be rewritten in place.
    await expect(
      dataSource.query(`UPDATE "sector_benchmark_snapshots" SET "avg_yield" = 9.99`)
    ).rejects.toThrow(/immutable/);
  });
});
