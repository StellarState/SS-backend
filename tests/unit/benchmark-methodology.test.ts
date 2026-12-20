import "reflect-metadata";
import fs from "fs";
import path from "path";
import express from "express";
import request from "supertest";
import { DataSource, getMetadataArgsStorage } from "typeorm";
import { SectorBenchmark } from "../../src/models/SectorBenchmark.model";
import { SectorBenchmarkSnapshot } from "../../src/models/SectorBenchmarkSnapshot.model";
import { BenchmarkService, type BenchmarkUpdatedEvent } from "../../src/services/benchmark.service";
import { createBenchmarkRouter } from "../../src/routes/benchmark.routes";
import { BENCHMARK_METHODOLOGIES, computeSnapshotHash } from "../../src/lib/benchmark-methodology";
import { logger } from "../../src/observability/logger";

/**
 * Issue #893 — benchmark methodology versioning, against real TypeORM
 * repositories on in-memory SQLite (unique indexes and transactions included).
 */

interface Fixture {
  description: string;
  events: BenchmarkUpdatedEvent[];
  expect: {
    published: Record<string, unknown>;
    byVersion: Record<string, Record<string, unknown>>;
    snapshots: Array<Record<string, unknown> & { sourceEventId: string }>;
  };
}

const FIXTURE_DIR = path.join(__dirname, "..", "fixtures", "benchmark-methodology");
const fixtures: Array<[string, Fixture]> = fs
  .readdirSync(FIXTURE_DIR)
  .filter((file) => file.endsWith(".json"))
  .sort()
  .map((file) => [file, JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, file), "utf8"))]);

// SQLite has no timestamptz; the shared test helper patches metadata the same way.
for (const column of getMetadataArgsStorage().columns) {
  if (
    (column.target === SectorBenchmark || column.target === SectorBenchmarkSnapshot) &&
    column.options.type === "timestamptz"
  ) {
    column.options.type = "datetime" as typeof column.options.type;
  }
}

let dataSource: DataSource;
let service: BenchmarkService;

beforeEach(async () => {
  dataSource = new DataSource({
    type: "sqlite",
    database: ":memory:",
    entities: [SectorBenchmark, SectorBenchmarkSnapshot],
    synchronize: true,
    logging: false,
  });
  await dataSource.initialize();
  service = new BenchmarkService(dataSource);
});

afterEach(async () => {
  await dataSource.destroy();
});

beforeAll(() => {
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});

afterAll(() => {
  jest.restoreAllMocks();
});

const v1Event = (overrides: Partial<BenchmarkUpdatedEvent> = {}): BenchmarkUpdatedEvent => ({
  sector: "logistics",
  avgYield: "6.20",
  avgDaysToSettle: "37.00",
  defaultRate: "1.14",
  formulaVersion: "1",
  datasetCutoff: "2026-12-31T23:59:59.000Z",
  inputCount: 44,
  eventId: "evt-v1",
  ...overrides,
});

const snapshotCount = () => dataSource.getRepository(SectorBenchmarkSnapshot).count();

describe("regression fixtures", () => {
  it.each(fixtures)("%s", async (_file, fixture) => {
    for (const event of fixture.events) {
      await service.ingestBenchmarkUpdated(event);
    }

    const published = await service.getSectorBenchmark("logistics");
    expect(published).toMatchObject(fixture.expect.published);

    for (const [version, expected] of Object.entries(fixture.expect.byVersion)) {
      expect(await service.getSectorBenchmark("logistics", version)).toMatchObject(expected);
    }

    const { entries, total } = await service.listSnapshots("logistics", 1, 100);
    expect(total).toBe(fixture.expect.snapshots.length);
    for (const expected of fixture.expect.snapshots) {
      const actual = entries.find((entry) => entry.sourceEventId === expected.sourceEventId);
      expect(actual).toMatchObject({ ...expected, integrityVerified: true });
    }

    // The published value always points at the snapshot that produced it.
    const source = entries.find((entry) => entry.id === published.methodology.snapshotId);
    expect(source).toMatchObject({
      avgYield: published.avgYield,
      formulaVersion: published.methodology.formulaVersion,
      superseded: false,
    });
  });

  it("covers every registered formula version", () => {
    const covered = new Set(
      fixtures.flatMap(([, fixture]) =>
        fixture.expect.snapshots.map((snapshot) => String(snapshot.formulaVersion))
      )
    );
    for (const version of Object.keys(BENCHMARK_METHODOLOGIES)) {
      expect(covered).toContain(version);
    }
  });
});

describe("methodology on every snapshot", () => {
  it("stores method, formula version, dataset cutoff and input count", async () => {
    await service.ingestBenchmarkUpdated(v1Event());

    const [row] = await dataSource.getRepository(SectorBenchmarkSnapshot).find();
    expect(row).toMatchObject({
      sector: "logistics",
      method: "sample_mean",
      formulaVersion: "1",
      inputCount: 44,
      sourceEventId: "evt-v1",
    });
    expect(new Date(row.datasetCutoff!).toISOString()).toBe("2026-12-31T23:59:59.000Z");

    const view = await service.getSectorBenchmark("logistics");
    expect(view.methodology).toMatchObject({
      method: "sample_mean",
      formulaVersion: "1",
      datasetCutoff: "2026-12-31T23:59:59.000Z",
      inputCount: 44,
      snapshotId: row.id,
      daysToSettleBasis: "realized",
    });
    expect(view.methodology.description).toMatch(/mean/i);
  });

  it("lists the registered methodologies", () => {
    expect(service.listMethodologies().map((m) => [m.formulaVersion, m.method])).toEqual([
      ["0", "legacy_unversioned"],
      ["1", "sample_mean"],
    ]);
  });
});

describe("incompatible formula values never mix", () => {
  it("rejects an unregistered formula version without storing anything", async () => {
    await expect(
      service.ingestBenchmarkUpdated(v1Event({ formulaVersion: "7" }))
    ).rejects.toMatchObject({ code: "UNKNOWN_BENCHMARK_FORMULA", statusCode: 422 });
    expect(await snapshotCount()).toBe(0);
  });

  it("rejects a method that does not match the formula version", async () => {
    await expect(
      service.ingestBenchmarkUpdated(v1Event({ method: "median" }))
    ).rejects.toMatchObject({ code: "BENCHMARK_METHOD_MISMATCH", statusCode: 422 });
  });

  it("requires provenance for versioned formulas", async () => {
    await expect(
      service.ingestBenchmarkUpdated(v1Event({ datasetCutoff: undefined }))
    ).rejects.toMatchObject({ code: "BENCHMARK_PROVENANCE_REQUIRED" });
    await expect(
      service.ingestBenchmarkUpdated(v1Event({ inputCount: undefined }))
    ).rejects.toMatchObject({ code: "BENCHMARK_PROVENANCE_REQUIRED" });
    expect(await snapshotCount()).toBe(0);
  });

  it.each([
    [{ avgYield: "-1" }],
    [{ avgYield: "1000" }],
    [{ defaultRate: "abc" }],
    [{ inputCount: -3 }],
    [{ inputCount: 1.5 }],
    [{ datasetCutoff: "not-a-date" }],
  ])("rejects invalid input %p", async (overrides) => {
    await expect(service.ingestBenchmarkUpdated(v1Event(overrides))).rejects.toMatchObject({
      code: "INVALID_BENCHMARK_VALUE",
      statusCode: 422,
    });
  });

  it("keeps one current row per formula version", async () => {
    await service.ingestBenchmarkUpdated({
      sector: "logistics",
      avgYield: "5.00",
      avgDaysToSettle: "30.00",
      defaultRate: "1.00",
      sampleCount: 9,
    });
    await service.ingestBenchmarkUpdated(v1Event());

    const rows = await dataSource
      .getRepository(SectorBenchmark)
      .find({ order: { formulaVersion: "ASC" } });
    expect(rows.map((r) => [r.formulaVersion, Number(r.avgYield), r.sampleCount])).toEqual([
      ["0", 5, 9],
      ["1", 6.2, 44],
    ]);
  });

  it("rejects an unknown formula version on read", async () => {
    await expect(service.getSectorBenchmark("logistics", "9")).rejects.toMatchObject({
      code: "UNKNOWN_BENCHMARK_FORMULA",
      statusCode: 400,
    });
  });
});

describe("historical snapshots stay reproducible", () => {
  it("treats a replayed event as a no-op", async () => {
    await service.ingestBenchmarkUpdated(v1Event());
    await service.ingestBenchmarkUpdated(v1Event({ avgYield: "8.00" }));

    expect(await snapshotCount()).toBe(1);
    expect((await service.getSectorBenchmark("logistics")).avgYield).toBe("6.20");
  });

  it("keeps earlier snapshots unchanged after later updates", async () => {
    await service.ingestBenchmarkUpdated(v1Event());
    const before = (await service.listSnapshots("logistics")).entries[0];

    await service.ingestBenchmarkUpdated(
      v1Event({ eventId: "evt-v1-next", avgYield: "7.00", datasetCutoff: "2027-01-31T00:00:00Z" })
    );

    expect(await service.getSnapshot("logistics", before.id)).toEqual(before);
  });

  it("detects a snapshot altered outside the service", async () => {
    await service.ingestBenchmarkUpdated(v1Event());
    const [row] = await dataSource.getRepository(SectorBenchmarkSnapshot).find();
    // Postgres rejects this with a trigger; SQLite lets the test simulate it.
    await dataSource.query(`UPDATE "sector_benchmark_snapshots" SET "avg_yield" = 9.5`);

    const snapshot = await service.getSnapshot("logistics", row.id);
    expect(snapshot.integrityVerified).toBe(false);
  });

  it("pins the content hash encoding", () => {
    expect(
      computeSnapshotHash({
        sector: "logistics",
        formulaVersion: "1",
        method: "sample_mean",
        datasetCutoff: "2026-12-31T23:59:59.000Z",
        inputCount: 44,
        avgYield: "6.20",
        avgDaysToSettle: "37.00",
        defaultRate: "1.14",
        sourceEventId: "evt-v1-2",
      })
    ).toBe("8109fac180219cb475b43976d811af62ff4aa1cdff56e45be9820d4d0b59764a");
  });
});

describe("version changes are auditable", () => {
  it("logs the change and marks the snapshot that changed the formula", async () => {
    const info = jest.spyOn(logger, "info");
    await service.ingestBenchmarkUpdated({
      sector: "logistics",
      avgYield: "5.00",
      avgDaysToSettle: "30.00",
      defaultRate: "1.00",
      eventId: "evt-legacy",
    });
    await service.ingestBenchmarkUpdated(v1Event());

    const { entries } = await service.listSnapshots("logistics");
    const upgrade = entries.find((entry) => entry.sourceEventId === "evt-v1");
    expect(upgrade?.previousFormulaVersion).toBe("0");
    expect(info).toHaveBeenCalledWith(
      "benchmark.methodology.changed",
      expect.objectContaining({
        sector: "logistics",
        from_formula_version: "0",
        to_formula_version: "1",
      })
    );
  });
});

describe("HTTP", () => {
  const app = () => {
    const server = express();
    server.use("/api/v1/benchmarks", createBenchmarkRouter({ benchmarkService: service }));
    return server;
  };

  it("exposes methodology metadata, history and individual snapshots", async () => {
    await service.ingestBenchmarkUpdated({
      sector: "logistics",
      avgYield: "5.00",
      avgDaysToSettle: "30.00",
      defaultRate: "1.00",
      eventId: "evt-legacy",
    });
    await service.ingestBenchmarkUpdated(v1Event());

    const methodologies = await request(app()).get("/api/v1/benchmarks/methodologies");
    expect(methodologies.status).toBe(200);
    expect(methodologies.body.data).toHaveLength(2);

    const current = await request(app()).get("/api/v1/benchmarks/logistics");
    expect(current.body.data.methodology).toMatchObject({ formulaVersion: "1", inputCount: 44 });

    const legacy = await request(app()).get("/api/v1/benchmarks/logistics?formula_version=0");
    expect(legacy.body.data).toMatchObject({
      avgYield: "5.00",
      methodology: { formulaVersion: "0", method: "legacy_unversioned" },
    });

    const history = await request(app()).get("/api/v1/benchmarks/logistics/snapshots?limit=1");
    expect(history.status).toBe(200);
    expect(history.body.data).toMatchObject({ total: 2, page: 1, limit: 1 });
    expect(history.body.data.entries).toHaveLength(1);

    const id = current.body.data.methodology.snapshotId;
    const one = await request(app()).get(`/api/v1/benchmarks/logistics/snapshots/${id}`);
    expect(one.body.data).toMatchObject({ id, formulaVersion: "1", integrityVerified: true });
  });

  it("returns 404 for unknown or malformed snapshot ids and 400 for unknown formulas", async () => {
    const malformed = await request(app()).get("/api/v1/benchmarks/logistics/snapshots/not-a-uuid");
    expect(malformed.status).toBe(404);

    const missing = await request(app()).get(
      "/api/v1/benchmarks/logistics/snapshots/00000000-0000-4000-8000-000000000000"
    );
    expect(missing.status).toBe(404);

    const unknown = await request(app()).get("/api/v1/benchmarks/logistics?formula_version=9");
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.code).toBe("UNKNOWN_BENCHMARK_FORMULA");
  });
});
