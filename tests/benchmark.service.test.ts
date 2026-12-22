import fs from "fs";
import path from "path";
import { DataSource } from "typeorm";
import {
  BenchmarkService,
  realizedSettlementDays,
  scheduledTenorDays,
} from "../src/services/benchmark.service";
import { SectorBenchmark } from "../src/models/SectorBenchmark.model";
import { SectorBenchmarkSnapshot } from "../src/models/SectorBenchmarkSnapshot.model";
import { Invoice } from "../src/models/Invoice.model";
import { InvoiceStatusHistory } from "../src/models/InvoiceStatusHistory.model";
import { InvoiceStatus } from "../src/types/enums";
import { ServiceError } from "../src/utils/service-error";

function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "invoice-1",
    sellerId: "issuer-1",
    invoiceNumber: "INV-1",
    customerName: "Acme",
    amount: "1000.0000",
    discountRate: "5.00",
    netAmount: "950.0000",
    dueDate: new Date("2026-02-01T00:00:00Z"),
    category: "logistics",
    ipfsHash: null,
    riskScore: null,
    status: InvoiceStatus.PUBLISHED,
    smartContractId: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    deletedAt: null,
    ...overrides,
  } as Invoice;
}

function createFakeDataSource(
  benchmarks: SectorBenchmark[] = [],
  invoices: Invoice[] = [],
  settledAtByInvoice: Record<string, Date> = {}
) {
  const saved = [...benchmarks];
  const snapshots: SectorBenchmarkSnapshot[] = [];
  const matches = (row: object, where: object) =>
    Object.entries(where).every(([k, v]) => (row as Record<string, unknown>)[k] === v);

  const getRepository = (entity: unknown) => {
    if (entity === SectorBenchmark) {
      return {
        findOneBy: async (where: Partial<SectorBenchmark>) =>
          saved.find((b) => matches(b, where)) ?? null,
        find: async ({ where }: { where: Partial<SectorBenchmark> }) =>
          saved.filter((b) => matches(b, where)),
        create: (data: Partial<SectorBenchmark>) => ({ ...data }) as SectorBenchmark,
        save: async (row: SectorBenchmark) => {
          const idx = saved.findIndex(
            (b) => b.sector === row.sector && b.formulaVersion === row.formulaVersion
          );
          const full = {
            ...row,
            id: row.id ?? `bench-${saved.length + 1}`,
            sampleCount: row.sampleCount ?? 0,
            lastEventId: row.lastEventId ?? null,
            createdAt: row.createdAt ?? new Date(),
            updatedAt: new Date(),
          } as SectorBenchmark;
          if (idx >= 0) saved[idx] = full;
          else saved.push(full);
          return full;
        },
      };
    }
    if (entity === SectorBenchmarkSnapshot) {
      const applyOptions = (opts: any) => {
        let result = snapshots.filter((s) => matches(s, opts?.where ?? {}));
        if (opts?.order?.createdAt === "DESC") result = [...result].reverse();
        if (typeof opts?.skip === "number") result = result.slice(opts.skip);
        if (typeof opts?.take === "number") result = result.slice(0, opts.take);
        return result;
      };
      return {
        findOneBy: async (where: Partial<SectorBenchmarkSnapshot>) =>
          snapshots.find((s) => matches(s, where)) ?? null,
        find: async (opts: any) => applyOptions(opts),
        count: async (opts: any) => snapshots.filter((s) => matches(s, opts?.where ?? {})).length,
        findAndCount: async (opts: any) => [
          applyOptions(opts),
          snapshots.filter((s) => matches(s, opts?.where ?? {})).length,
        ],
        create: (data: Partial<SectorBenchmarkSnapshot>) =>
          ({ ...data }) as SectorBenchmarkSnapshot,
        save: async (row: SectorBenchmarkSnapshot) => {
          const full = {
            ...row,
            id: `snap-${snapshots.length + 1}`,
            createdAt: new Date(),
          } as SectorBenchmarkSnapshot;
          snapshots.push(full);
          return full;
        },
      };
    }
    if (entity === Invoice) {
      return {
        findOneBy: async (where: { id: string }) => invoices.find((i) => i.id === where.id) ?? null,
      };
    }
    if (entity === InvoiceStatusHistory) {
      return {
        findOne: async (options: {
          where: { invoiceId: string; toStatus: string };
          order?: { createdAt: "ASC" };
        }) => {
          const settledAt = settledAtByInvoice[options.where.invoiceId];
          if (!settledAt) return null;
          return {
            invoiceId: options.where.invoiceId,
            toStatus: options.where.toStatus,
            createdAt: settledAt,
          } as InvoiceStatusHistory;
        },
      };
    }
    throw new Error(`Unexpected entity in test fake: ${String(entity)}`);
  };

  return {
    getRepository,
    transaction: async (work: (manager: { getRepository: typeof getRepository }) => unknown) =>
      work({ getRepository }),
  } as unknown as DataSource;
}

describe("BenchmarkService", () => {
  it("indexes BenchmarkUpdated events and returns sector averages", async () => {
    const service = new BenchmarkService(createFakeDataSource());

    await service.ingestBenchmarkUpdated({
      sector: "Logistics",
      avgYield: "6.50",
      avgDaysToSettle: "45.00",
      defaultRate: "2.10",
      sampleCount: 12,
      eventId: "evt-1",
    });

    const result = await service.getSectorBenchmark("logistics");

    expect(result.sector).toBe("logistics");
    expect(result.avgYield).toBe("6.50");
    expect(result.avgDaysToSettle).toBe("45.00");
    expect(result.defaultRate).toBe("2.10");
    expect(result.sampleCount).toBe(12);
  });

  it("returns 404 for sectors with no benchmark data", async () => {
    const service = new BenchmarkService(createFakeDataSource());

    await expect(service.getSectorBenchmark("unknown-sector")).rejects.toMatchObject({
      code: "BENCHMARK_NOT_FOUND",
      statusCode: 404,
    });
  });

  it("invalidates the sector cache when a new BenchmarkUpdated arrives", async () => {
    const stored: SectorBenchmark[] = [];
    const dataSource = createFakeDataSource(stored);
    const service = new BenchmarkService(dataSource);

    await service.ingestBenchmarkUpdated({
      sector: "retail",
      avgYield: "5.00",
      avgDaysToSettle: "30.00",
      defaultRate: "1.00",
    });
    const first = await service.getSectorBenchmark("retail");
    expect(first.avgYield).toBe("5.00");

    // Second event must replace the cached value.
    await service.ingestBenchmarkUpdated({
      sector: "retail",
      avgYield: "7.25",
      avgDaysToSettle: "28.00",
      defaultRate: "1.50",
    });
    const second = await service.getSectorBenchmark("retail");
    expect(second.avgYield).toBe("7.25");
  });

  it("compares invoice metrics side-by-side with its sector benchmark", async () => {
    const invoice = makeInvoice();
    const service = new BenchmarkService(createFakeDataSource([], [invoice]));

    await service.ingestBenchmarkUpdated({
      sector: "logistics",
      avgYield: "6.50",
      avgDaysToSettle: "45.00",
      defaultRate: "2.10",
    });

    const comparison = await service.getInvoiceBenchmark("invoice-1");

    expect(comparison.sector).toBe("logistics");
    expect(comparison.invoice.yield).toBe("5.00");
    // PUBLISHED invoices have contractual tenor but no realized settlement.
    expect(comparison.invoice.scheduledTenorDays).toBe(31);
    expect(comparison.invoice.realizedSettlementDays).toBeNull();
    expect(comparison.invoice.daysToSettle).toBeNull();
    expect(comparison.invoice.settledAt).toBeNull();
    expect(comparison.benchmark?.avgYield).toBe("6.50");
  });

  it("flags realized settlement days as not comparable with a legacy benchmark (#893)", async () => {
    const service = new BenchmarkService(createFakeDataSource([], [makeInvoice()]));
    await service.ingestBenchmarkUpdated({
      sector: "logistics",
      avgYield: "6.50",
      avgDaysToSettle: "45.00",
      defaultRate: "2.10",
    });

    const comparison = await service.getInvoiceBenchmark("invoice-1");

    expect(comparison.benchmark?.methodology.formulaVersion).toBe("0");
    expect(comparison.comparability).toEqual({
      realizedSettlementDays: false,
      reason: "Formula version 0 does not measure realized settlement days.",
    });
  });

  it("compares realized settlement days with a realized-basis benchmark (#893)", async () => {
    const service = new BenchmarkService(createFakeDataSource([], [makeInvoice()]));
    await service.ingestBenchmarkUpdated({
      sector: "logistics",
      avgYield: "6.50",
      avgDaysToSettle: "45.00",
      defaultRate: "2.10",
      formulaVersion: "1",
      datasetCutoff: "2026-12-31T00:00:00Z",
      inputCount: 30,
    });

    const comparison = await service.getInvoiceBenchmark("invoice-1");

    expect(comparison.benchmark?.methodology).toMatchObject({
      formulaVersion: "1",
      daysToSettleBasis: "realized",
    });
    expect(comparison.comparability).toEqual({ realizedSettlementDays: true, reason: null });
  });

  it("returns a null benchmark when the invoice has no sector data", async () => {
    const invoice = makeInvoice({ category: null });
    const service = new BenchmarkService(createFakeDataSource([], [invoice]));

    const comparison = await service.getInvoiceBenchmark("invoice-1");

    expect(comparison.benchmark).toBeNull();
  });

  it("rejects an event without a sector", async () => {
    const service = new BenchmarkService(createFakeDataSource());

    await expect(
      service.ingestBenchmarkUpdated({
        sector: "  ",
        avgYield: "1.00",
        avgDaysToSettle: "1.00",
        defaultRate: "0.00",
      })
    ).rejects.toBeInstanceOf(ServiceError);
  });
});

describe("BenchmarkService valuation metadata (issue #1022)", () => {
  const cut = "2026-11-30T23:59:59.000Z";

  async function ingestV1(service: BenchmarkService, eventId = "evt-1022") {
    await service.ingestBenchmarkUpdated({
      sector: "logistics",
      avgYield: "6.50",
      avgDaysToSettle: "45.00",
      defaultRate: "2.10",
      formulaVersion: "1",
      datasetCutoff: cut,
      inputCount: 40,
      eventId,
    });
  }

  it("exposes a stable as-of timestamp, source and methodology version on uncached reads", async () => {
    const service = new BenchmarkService(createFakeDataSource());
    await ingestV1(service);

    const result = await service.getSectorBenchmark("logistics");

    expect(result).toMatchObject({
      avgYield: "6.50",
      avgDaysToSettle: "45.00",
      defaultRate: "2.10",
      sampleCount: 40,
      asOf: cut,
      methodologyVersion: "1",
      source: {
        dataset: "invoice_settlements",
        reference: result.methodology.snapshotId,
        datasetCutoff: cut,
        eventId: "evt-1022",
      },
    });
    expect(Number.isNaN(Date.parse(result.calculatedAt))).toBe(false);
    expect(result.asOf).not.toBe(result.calculatedAt);
  });

  it("returns the same valuation metadata for cached reads", async () => {
    const service = new BenchmarkService(createFakeDataSource());
    await ingestV1(service);

    const first = await service.getSectorBenchmark("logistics");
    const second = await service.getSectorBenchmark("logistics");

    expect(second).toEqual(first);
    expect(second.asOf).toBe(first.asOf);
    expect(second.calculatedAt).toBe(first.calculatedAt);
    expect(second.source).toEqual(first.source);
  });

  it("falls back to calculation time for legacy rows without a dataset cutoff", async () => {
    const service = new BenchmarkService(createFakeDataSource());
    await service.ingestBenchmarkUpdated({
      sector: "retail",
      avgYield: "5.00",
      avgDaysToSettle: "30.00",
      defaultRate: "1.00",
      eventId: "evt-legacy-1022",
    });

    const result = await service.getSectorBenchmark("retail");

    expect(result.methodologyVersion).toBe("0");
    expect(result.source).toMatchObject({
      dataset: "invoice_settlements",
      reference: result.methodology.snapshotId,
      datasetCutoff: null,
      eventId: "evt-legacy-1022",
    });
    expect(result.asOf).toBe(result.calculatedAt);
  });

  it("includes valuation metadata on snapshot history entries", async () => {
    const service = new BenchmarkService(createFakeDataSource());
    await ingestV1(service, "evt-snapshot-1022");

    const { entries } = await service.listSnapshots("logistics");

    expect(entries[0]).toMatchObject({
      asOf: cut,
      methodologyVersion: "1",
      source: {
        dataset: "invoice_settlements",
        reference: entries[0]!.id,
        datasetCutoff: cut,
        eventId: "evt-snapshot-1022",
      },
    });
    expect(entries[0]!.calculatedAt).toBe(entries[0]!.createdAt);
  });

  it("documents the metadata in OpenAPI while keeping existing numeric fields", () => {
    const spec = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "docs", "openapi.json"), "utf8")
    );
    const schemas = spec.components.schemas;

    for (const schemaName of ["SectorBenchmark", "BenchmarkSnapshot"]) {
      const schema = schemas[schemaName];
      expect(schema.properties).toMatchObject({
        asOf: { type: "string", format: "date-time" },
        calculatedAt: { type: "string", format: "date-time" },
        methodologyVersion: { type: "string" },
        source: { $ref: "#/components/schemas/BenchmarkSource" },
      });
      expect(schema.required).toEqual(
        expect.arrayContaining(["asOf", "calculatedAt", "methodologyVersion", "source"])
      );
    }
    expect(schemas.SectorBenchmark.properties).toMatchObject({
      avgYield: { type: "string" },
      avgDaysToSettle: { type: "string" },
      defaultRate: { type: "string" },
      sampleCount: { type: "integer" },
    });
    expect(schemas.BenchmarkSource.properties).toHaveProperty("dataset");
    expect(schemas.BenchmarkSource.properties).toHaveProperty("reference");
    expect(schemas.BenchmarkSource.properties).toHaveProperty("datasetCutoff");
    expect(schemas.BenchmarkSource.properties).toHaveProperty("eventId");
  });
});

describe("BenchmarkService realized settlement duration (issue #778)", () => {
  const createdAt = new Date("2026-01-01T00:00:00.000Z");
  const dueDate = new Date("2026-02-01T00:00:00.000Z");

  function compare(status: InvoiceStatus, settledAt?: Date, overrides: Partial<Invoice> = {}) {
    const invoice = makeInvoice({ status, createdAt, dueDate, ...overrides });
    const service = new BenchmarkService(
      createFakeDataSource([], [invoice], settledAt ? { [invoice.id]: settledAt } : {})
    );
    return service.getInvoiceBenchmark(invoice.id);
  }

  it("uses the actual settlement time for early repayment", async () => {
    const result = await compare(InvoiceStatus.SETTLED, new Date("2026-01-06T00:00:00.000Z"));

    expect(result.invoice.scheduledTenorDays).toBe(31);
    expect(result.invoice.realizedSettlementDays).toBe(5);
    expect(result.invoice.daysToSettle).toBe(5);
    expect(result.invoice.settledAt).toBe("2026-01-06T00:00:00.000Z");
  });

  it("reports matching scheduled and realized durations on the due date", async () => {
    const result = await compare(InvoiceStatus.SETTLED, dueDate);

    expect(result.invoice.scheduledTenorDays).toBe(31);
    expect(result.invoice.realizedSettlementDays).toBe(31);
  });

  it("keeps late settlement distinguishable from scheduled tenor", async () => {
    const result = await compare(InvoiceStatus.SETTLED, new Date("2026-02-11T00:00:00.000Z"));

    expect(result.invoice.scheduledTenorDays).toBe(31);
    expect(result.invoice.realizedSettlementDays).toBe(41);
    expect(result.invoice.daysToSettle).not.toBe(result.invoice.scheduledTenorDays);
  });

  it("exposes unavailable realized duration for unsettled invoices", async () => {
    // History may exist for other transitions; an unsettled invoice must not
    // claim a realized settlement time.
    const result = await compare(InvoiceStatus.FUNDED, new Date("2026-01-10T00:00:00.000Z"));

    expect(result.invoice.scheduledTenorDays).toBe(31);
    expect(result.invoice.realizedSettlementDays).toBeNull();
    expect(result.invoice.daysToSettle).toBeNull();
    expect(result.invoice.settledAt).toBeNull();
  });

  it("returns null instead of a zero-day observation for invalid timestamps", async () => {
    const invalid = new Date("not-a-date");
    const result = await compare(InvoiceStatus.SETTLED, new Date("2026-01-10T00:00:00.000Z"), {
      createdAt: invalid,
      dueDate: invalid,
    });

    expect(result.invoice.scheduledTenorDays).toBeNull();
    expect(result.invoice.realizedSettlementDays).toBeNull();
    expect(result.invoice.daysToSettle).toBeNull();
  });

  it("ignores an invalid recorded settlement timestamp", async () => {
    const result = await compare(InvoiceStatus.SETTLED, new Date("invalid"));

    expect(result.invoice.settledAt).toBeNull();
    expect(result.invoice.realizedSettlementDays).toBeNull();
    expect(result.invoice.scheduledTenorDays).toBe(31);
  });

  it("validates tenor and realized helpers against backwards timestamps", () => {
    const invoice = makeInvoice({
      createdAt: new Date("2026-02-01T00:00:00.000Z"),
      dueDate: new Date("2026-01-01T00:00:00.000Z"),
    });

    expect(scheduledTenorDays(invoice)).toBeNull();
    expect(realizedSettlementDays(invoice, new Date("2026-01-15T00:00:00.000Z"))).toBeNull();
    expect(realizedSettlementDays(invoice, invoice.createdAt)).toBe(0);
  });
});
