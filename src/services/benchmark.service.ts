import { DataSource, type EntityManager } from "typeorm";
import { SectorBenchmark } from "../models/SectorBenchmark.model";
import { SectorBenchmarkSnapshot } from "../models/SectorBenchmarkSnapshot.model";
import { Invoice } from "../models/Invoice.model";
import { InvoiceStatusHistory } from "../models/InvoiceStatusHistory.model";
import { InvoiceStatus } from "../types/enums";
import { ServiceError } from "../utils/service-error";
import { TtlCache } from "../lib/ttl-cache";
import { Decimal } from "decimal.js";
import { logger } from "../observability/logger";
import {
  BENCHMARK_METHODOLOGIES,
  LEGACY_FORMULA_VERSION,
  compareFormulaVersions,
  computeSnapshotHash,
  getMethodology,
  normalizeMetric,
  type BenchmarkMethodology,
} from "../lib/benchmark-methodology";

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_TTL_SECONDS = CACHE_TTL_MS / 1000;
const MS_PER_DAY = 86_400_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BenchmarkUpdatedEvent {
  sector: string;
  avgYield: string;
  avgDaysToSettle: string;
  defaultRate: string;
  /** Legacy name for `inputCount`. */
  sampleCount?: number;
  eventId?: string;
  occurredAt?: Date;
  /** Methodology metadata (issue #893). Absent on legacy events. */
  formulaVersion?: string | number;
  method?: string;
  datasetCutoff?: Date | string;
  inputCount?: number;
}

export const BENCHMARK_SOURCE_DATASET = "invoice_settlements" as const;

/** Source dataset and immutable reference behind a benchmark valuation (issue #1022). */
export interface BenchmarkSourceView {
  dataset: typeof BENCHMARK_SOURCE_DATASET;
  /** Snapshot id that produced the valuation; null for legacy rows without one. */
  reference: string | null;
  /** Latest source data timestamp considered, when recorded. */
  datasetCutoff: string | null;
  /** Contract event that published the value, when recorded. */
  eventId: string | null;
}

/** Valuation timestamp and methodology metadata carried by benchmark responses (issue #1022). */
export interface BenchmarkValuationView {
  /**
   * Stable as-of timestamp of the underlying data: datasetCutoff when recorded,
   * otherwise the calculation time. Never later than the source data it came from.
   */
  asOf: string;
  /** When the valuation snapshot was calculated/published. */
  calculatedAt: string;
  /** Registered formula version (methodology identifier) that produced the value. */
  methodologyVersion: string;
  source: BenchmarkSourceView;
}

/** Methodology metadata carried by every benchmark response (issue #893). */
export interface BenchmarkMethodologyView {
  method: string;
  formulaVersion: string;
  datasetCutoff: string | null;
  inputCount: number;
  snapshotId: string | null;
  description: string;
  daysToSettleBasis: BenchmarkMethodology["daysToSettleBasis"];
}

export interface SectorBenchmarkView extends BenchmarkValuationView {
  sector: string;
  avgYield: string;
  /** Realized settlement duration in days, not scheduled invoice tenor. */
  avgDaysToSettle: string;
  defaultRate: string;
  sampleCount: number;
  updatedAt: string;
  methodology: BenchmarkMethodologyView;
}

export interface BenchmarkSnapshotView extends BenchmarkValuationView {
  id: string;
  sector: string;
  method: string;
  formulaVersion: string;
  datasetCutoff: string | null;
  inputCount: number;
  avgYield: string;
  avgDaysToSettle: string;
  defaultRate: string;
  sourceEventId: string | null;
  /**
   * Formula version the sector was published under when this snapshot was
   * recorded, when different: the audit marker of a methodology change.
   */
  previousFormulaVersion: string | null;
  /** Recorded but not published because a later dataset cutoff was already live. */
  superseded: boolean;
  contentHash: string;
  /** The content hash recomputed from the stored fields matches. */
  integrityVerified: boolean;
  createdAt: string;
}

export interface BenchmarkSnapshotPage {
  entries: BenchmarkSnapshotView[];
  total: number;
  page: number;
  limit: number;
}

/**
 * Invoice-side metrics compared against a sector benchmark (issue #778).
 *
 * `scheduledTenorDays` is contractual (due date minus creation) and says
 * nothing about when the invoice actually settled. `realizedSettlementDays`
 * is observed: creation to the recorded settlement transition, only available
 * once the invoice has settled. Both are rounded whole days, matching the
 * sector benchmark's `avgDaysToSettle`.
 *
 * `daysToSettle` is kept as a deprecated alias of `realizedSettlementDays` so
 * existing clients keep a correctly-based value instead of a scheduled tenor
 * masquerading as realized performance.
 */
export interface InvoiceBenchmarkMetrics {
  yield: string;
  /** Contractual due date minus creation date, in days; null if invalid. */
  scheduledTenorDays: number | null;
  /** Creation to actual settlement, in days; null while unsettled or invalid. */
  realizedSettlementDays: number | null;
  /** @deprecated Use `realizedSettlementDays`. */
  daysToSettle: number | null;
  /** Authoritative settlement timestamp, ISO-8601; null while unsettled. */
  settledAt: string | null;
  amount: string;
  status: string;
}

export interface InvoiceBenchmarkComparison {
  invoiceId: string;
  sector: string | null;
  invoice: InvoiceBenchmarkMetrics;
  benchmark: SectorBenchmarkView | null;
  /**
   * Which invoice metrics can be compared with the benchmark. A benchmark
   * whose formula measured days-to-settle on another basis is not comparable
   * with the invoice's realized settlement days (issue #893).
   */
  comparability: {
    realizedSettlementDays: boolean;
    reason: string | null;
  };
}

/**
 * Sector benchmark aggregates (#676). `ingestBenchmarkUpdated` is the
 * indexer entry point for BenchmarkUpdated contract events; reads go
 * through a 5-minute TTL cache that is invalidated per sector on write.
 */
export class BenchmarkService {
  private readonly cache = new TtlCache({ ttlSeconds: CACHE_TTL_SECONDS, namespace: "benchmark" });
  private readonly comparisonCache = new TtlCache({
    ttlSeconds: CACHE_TTL_SECONDS,
    namespace: "benchmark-comparison",
  });

  constructor(private readonly dataSource: DataSource) {}

  /**
   * Indexer: records a BenchmarkUpdated event as an immutable snapshot and
   * publishes it as the current value for its sector and formula version.
   *
   * - Unknown formula versions, or a method that does not match the declared
   *   version, are rejected: their values cannot be described or compared.
   * - Values are only ever replaced by values from the same formula version,
   *   and every field is replaced together, so nothing is mixed across
   *   formulas or samples.
   * - A snapshot with an older dataset cutoff than the live one is recorded
   *   (as superseded) but not published.
   * - Replaying an event id is a no-op.
   */
  async ingestBenchmarkUpdated(event: BenchmarkUpdatedEvent): Promise<SectorBenchmark> {
    const sector = event.sector.trim().toLowerCase();
    if (!sector) {
      throw new ServiceError("INVALID_SECTOR", "sector is required", 400);
    }

    const formulaVersion = String(event.formulaVersion ?? LEGACY_FORMULA_VERSION).trim();
    const methodology = getMethodology(formulaVersion);
    if (!methodology) {
      throw new ServiceError(
        "UNKNOWN_BENCHMARK_FORMULA",
        `Benchmark formula version "${formulaVersion}" is not registered.`,
        422,
        { formulaVersion }
      );
    }
    if (event.method !== undefined && event.method !== methodology.method) {
      throw new ServiceError(
        "BENCHMARK_METHOD_MISMATCH",
        `Formula version ${formulaVersion} uses method "${methodology.method}", not "${event.method}".`,
        422,
        { formulaVersion, expected: methodology.method, received: event.method }
      );
    }

    const datasetCutoff = parseCutoff(event.datasetCutoff);
    const rawInputCount = event.inputCount ?? event.sampleCount;
    if (
      rawInputCount !== undefined &&
      (!Number.isSafeInteger(rawInputCount) || rawInputCount < 0)
    ) {
      throw invalidValue("inputCount must be a non-negative integer.");
    }
    if (methodology.requiresProvenance && (!datasetCutoff || rawInputCount === undefined)) {
      throw new ServiceError(
        "BENCHMARK_PROVENANCE_REQUIRED",
        `Formula version ${formulaVersion} requires datasetCutoff and inputCount.`,
        422,
        { formulaVersion }
      );
    }

    let metrics: { avgYield: string; avgDaysToSettle: string; defaultRate: string };
    try {
      metrics = {
        avgYield: normalizeMetric(event.avgYield, "avgYield", 3),
        avgDaysToSettle: normalizeMetric(event.avgDaysToSettle, "avgDaysToSettle", 6),
        defaultRate: normalizeMetric(event.defaultRate, "defaultRate", 3),
      };
    } catch (err) {
      throw invalidValue((err as Error).message);
    }

    const eventId = event.eventId ?? null;
    const result = await this.dataSource.transaction(async (manager: EntityManager) => {
      const snapshots = manager.getRepository(SectorBenchmarkSnapshot);
      const current = manager.getRepository(SectorBenchmark);

      let row = await current.findOneBy({ sector, formulaVersion });

      if (eventId) {
        const replay = await snapshots.findOneBy({ sourceEventId: eventId });
        if (replay) {
          return { row, snapshot: replay, replayed: true };
        }
      }

      // The formula the sector was published under before this event; a
      // snapshot under a different formula is the audit marker of a change.
      const published = pickPublished(await current.find({ where: { sector } }));
      const superseded =
        !!row?.datasetCutoff && !!datasetCutoff && datasetCutoff < row.datasetCutoff;
      // Legacy events without a count keep the previously published count.
      const inputCount = rawInputCount ?? row?.sampleCount ?? 0;

      const content = {
        sector,
        formulaVersion,
        method: methodology.method,
        datasetCutoff: datasetCutoff ? datasetCutoff.toISOString() : null,
        inputCount,
        ...metrics,
        sourceEventId: eventId,
      };
      const snapshot = await snapshots.save(
        snapshots.create({
          ...content,
          datasetCutoff,
          previousFormulaVersion:
            published && published.formulaVersion !== formulaVersion
              ? published.formulaVersion
              : null,
          superseded,
          contentHash: computeSnapshotHash(content),
        })
      );

      if (!superseded) {
        row ??= current.create({ sector, formulaVersion });
        row.method = methodology.method;
        row.datasetCutoff = datasetCutoff;
        row.avgYield = metrics.avgYield;
        row.avgDaysToSettle = metrics.avgDaysToSettle;
        row.defaultRate = metrics.defaultRate;
        row.sampleCount = inputCount;
        row.lastEventId = eventId ?? row.lastEventId ?? null;
        row.snapshotId = snapshot.id;
        row = await current.save(row);
      }
      return { row, snapshot, replayed: false };
    });

    if (!result.replayed) {
      if (result.snapshot.previousFormulaVersion !== null) {
        logger.info("benchmark.methodology.changed", {
          sector,
          from_formula_version: result.snapshot.previousFormulaVersion,
          to_formula_version: formulaVersion,
          snapshot_id: result.snapshot.id,
        });
      }
      if (result.snapshot.superseded) {
        logger.warn("benchmark.snapshot.superseded", {
          sector,
          formula_version: formulaVersion,
          snapshot_id: result.snapshot.id,
          dataset_cutoff: result.snapshot.datasetCutoff?.toISOString() ?? null,
        });
      }
      this.cache.invalidatePrefix(sector);
      this.comparisonCache.clear();
    }

    if (!result.row) {
      throw new ServiceError(
        "BENCHMARK_NOT_FOUND",
        `No published benchmark for sector "${sector}" and formula ${formulaVersion}`,
        404
      );
    }
    return result.row;
  }

  /**
   * Current benchmark for a sector. Without `formulaVersion` this is the
   * value from the highest registered formula the sector has data for.
   */
  async getSectorBenchmark(sector: string, formulaVersion?: string): Promise<SectorBenchmarkView> {
    const normalized = sector.trim().toLowerCase();
    if (formulaVersion !== undefined && !getMethodology(formulaVersion)) {
      throw new ServiceError(
        "UNKNOWN_BENCHMARK_FORMULA",
        `Benchmark formula version "${formulaVersion}" is not registered.`,
        400,
        { formulaVersion }
      );
    }
    const cacheKey = `${normalized}:${formulaVersion ?? "published"}`;
    const cached = await this.cache.get<SectorBenchmarkView>(cacheKey);
    if (cached) return cached;

    const repo = this.dataSource.getRepository(SectorBenchmark);
    const row =
      formulaVersion !== undefined
        ? await repo.findOneBy({ sector: normalized, formulaVersion })
        : pickPublished(await repo.find({ where: { sector: normalized } }));
    if (!row) {
      throw new ServiceError(
        "BENCHMARK_NOT_FOUND",
        formulaVersion !== undefined
          ? `No benchmark data for sector "${normalized}" with formula ${formulaVersion}`
          : `No benchmark data for sector "${normalized}"`,
        404
      );
    }

    const snapshot = row.snapshotId
      ? await this.dataSource
          .getRepository(SectorBenchmarkSnapshot)
          .findOneBy({ id: row.snapshotId })
      : null;
    const view = toView(row, snapshot);
    await this.cache.set(cacheKey, view);
    return view;
  }

  /** Audit trail: every snapshot recorded for a sector, newest first. */
  async listSnapshots(sector: string, page = 1, limit = 20): Promise<BenchmarkSnapshotPage> {
    const where = { sector: sector.trim().toLowerCase() };
    const repo = this.dataSource.getRepository(SectorBenchmarkSnapshot) as {
      findAndCount?: (options: unknown) => Promise<[SectorBenchmarkSnapshot[], number]>;
      find?: (options: unknown) => Promise<SectorBenchmarkSnapshot[]>;
      count?: (options: unknown) => Promise<number>;
    };
    let rows: SectorBenchmarkSnapshot[];
    let total: number;
    const options = {
      where,
      order: { createdAt: "DESC" },
      skip: (page - 1) * limit,
      take: limit,
    };
    if (typeof repo.findAndCount === "function") {
      [rows, total] = await repo.findAndCount(options);
    } else if (typeof repo.find === "function") {
      rows = await repo.find(options);
      total = typeof repo.count === "function" ? await repo.count({ where }) : rows.length;
    } else {
      rows = [];
      total = 0;
    }
    return { entries: rows.map(toSnapshotView), total, page, limit };
  }

  /** One historical snapshot, exactly as published, with an integrity check. */
  async getSnapshot(sector: string, snapshotId: string): Promise<BenchmarkSnapshotView> {
    const row = !UUID_PATTERN.test(snapshotId)
      ? null
      : await this.dataSource.getRepository(SectorBenchmarkSnapshot).findOneBy({
          id: snapshotId,
          sector: sector.trim().toLowerCase(),
        });
    if (!row) {
      throw new ServiceError("BENCHMARK_SNAPSHOT_NOT_FOUND", "Benchmark snapshot not found", 404);
    }
    return toSnapshotView(row);
  }

  /** The registered formulas, oldest first. */
  listMethodologies(): BenchmarkMethodology[] {
    return Object.values(BENCHMARK_METHODOLOGIES).sort((a, b) =>
      compareFormulaVersions(a.formulaVersion, b.formulaVersion)
    );
  }

  /** Invoice metrics side-by-side with its sector benchmark (#676). */
  async getInvoiceBenchmark(invoiceId: string): Promise<InvoiceBenchmarkComparison> {
    const cached = await this.comparisonCache.get<InvoiceBenchmarkComparison>(invoiceId);
    if (cached) return cached;

    const invoice = await this.dataSource.getRepository(Invoice).findOneBy({ id: invoiceId });
    if (!invoice) {
      throw new ServiceError("INVOICE_NOT_FOUND", "Invoice not found", 404);
    }

    let benchmark: SectorBenchmarkView | null = null;
    if (invoice.category) {
      try {
        benchmark = await this.getSectorBenchmark(invoice.category);
      } catch (err) {
        if ((err as ServiceError).code !== "BENCHMARK_NOT_FOUND") throw err;
      }
    }

    const settledAt = await this.findSettlementTime(invoice);
    const realized = realizedSettlementDays(invoice, settledAt);
    const comparison: InvoiceBenchmarkComparison = {
      invoiceId: invoice.id,
      sector: invoice.category,
      invoice: {
        yield: invoice.discountRate,
        scheduledTenorDays: scheduledTenorDays(invoice),
        realizedSettlementDays: realized,
        daysToSettle: realized,
        settledAt: settledAt ? settledAt.toISOString() : null,
        amount: invoice.amount,
        status: invoice.status,
      },
      benchmark,
      comparability: settlementComparability(benchmark),
    };

    await this.comparisonCache.set(invoiceId, comparison);
    return comparison;
  }

  invalidateSector(sector: string): void {
    this.cache.invalidatePrefix(sector.trim().toLowerCase());
    this.comparisonCache.clear();
  }

  /**
   * Asynchronously recalculate a sector benchmark from the current invoice
   * source state. Idempotent: re-running with the same source revision is a
   * no-op thanks to the event id derived from that revision.
   */
  async recalculateBenchmark(sector: string): Promise<SectorBenchmark> {
    return this.recalculateSectorBenchmark(sector);
  }

  async recalculateSectorBenchmark(sector: string): Promise<SectorBenchmark> {
    const normalized = sector.trim().toLowerCase();
    const invoices = await this.dataSource.getRepository(Invoice).find({
      where: { category: normalized },
    });
    if (!invoices.length) {
      throw new ServiceError("BENCHMARK_NOT_FOUND", `No invoices for sector "${normalized}"`, 404);
    }

    const yields = invoices.map((inv) => Number(inv.discountRate) || 0);
    const avgYield = yields.reduce((a, b) => a + b, 0) / yields.length;
    const defaultCount = invoices.filter(
      (inv) => inv.status === InvoiceStatus.CANCELLED || inv.status === InvoiceStatus.REJECTED
    ).length;
    const defaultRate = (defaultCount / invoices.length) * 100;
    const realizedDays = invoices
      .map((inv) => scheduledTenorDays(inv))
      .filter((d): d is number => d !== null);
    const avgDays = realizedDays.length
      ? realizedDays.reduce((a, b) => a + b, 0) / realizedDays.length
      : 0;

    const sourceRevision = invoices
      .map((inv) => new Date(inv.updatedAt).getTime())
      .reduce((a, b) => Math.max(a, b), 0);

    return this.ingestBenchmarkUpdated({
      sector: normalized,
      avgYield: avgYield.toFixed(2),
      avgDaysToSettle: avgDays.toFixed(2),
      defaultRate: defaultRate.toFixed(2),
      formulaVersion: "1",
      datasetCutoff: new Date().toISOString(),
      inputCount: invoices.length,
      eventId: `recalc-${normalized}-${sourceRevision}`,
    });
  }

  /**
   * Settlement time from the append-only status history, which is written in
   * the same transaction as the status change. Invoices that are not settled,
   * or that predate history recording, have no realized duration.
   */
  private async findSettlementTime(invoice: Invoice): Promise<Date | null> {
    if (invoice.status !== InvoiceStatus.SETTLED) return null;

    const history = await this.dataSource.getRepository(InvoiceStatusHistory).findOne({
      where: { invoiceId: invoice.id, toStatus: InvoiceStatus.SETTLED },
      order: { createdAt: "ASC" },
    });
    if (!history) return null;

    const settledAt = asValidDate(history.createdAt);
    return settledAt;
  }
}

function toView(
  row: SectorBenchmark,
  snapshot: SectorBenchmarkSnapshot | null = null
): SectorBenchmarkView {
  const methodology = getMethodology(row.formulaVersion);
  const updatedAt = isoOrNull(row.updatedAt) ?? new Date(0).toISOString();
  const datasetCutoff = isoOrNull(row.datasetCutoff);
  const calculatedAt = isoOrNull(snapshot?.createdAt) ?? updatedAt;
  return {
    sector: row.sector,
    avgYield: fixed2(row.avgYield),
    avgDaysToSettle: fixed2(row.avgDaysToSettle),
    defaultRate: fixed2(row.defaultRate),
    sampleCount: row.sampleCount,
    asOf: datasetCutoff ?? calculatedAt,
    calculatedAt,
    methodologyVersion: row.formulaVersion,
    source: {
      dataset: BENCHMARK_SOURCE_DATASET,
      reference: snapshot?.id ?? row.snapshotId ?? null,
      datasetCutoff,
      eventId: snapshot?.sourceEventId ?? row.lastEventId ?? null,
    },
    updatedAt,
    methodology: {
      method: row.method,
      formulaVersion: row.formulaVersion,
      datasetCutoff: row.datasetCutoff ? row.datasetCutoff.toISOString() : null,
      inputCount: row.sampleCount,
      snapshotId: row.snapshotId ?? null,
      description: methodology?.description ?? "Unregistered formula version.",
      daysToSettleBasis: methodology?.daysToSettleBasis ?? "unspecified",
    },
  };
}

function toSnapshotView(row: SectorBenchmarkSnapshot): BenchmarkSnapshotView {
  const createdAt = isoOrNull(row.createdAt) ?? new Date(0).toISOString();
  const datasetCutoff = isoOrNull(row.datasetCutoff);
  const avgYield = fixed2(row.avgYield);
  const avgDaysToSettle = fixed2(row.avgDaysToSettle);
  const defaultRate = fixed2(row.defaultRate);
  const recomputed = computeSnapshotHash({
    sector: row.sector,
    formulaVersion: row.formulaVersion,
    method: row.method,
    datasetCutoff,
    inputCount: row.inputCount,
    avgYield,
    avgDaysToSettle,
    defaultRate,
    sourceEventId: row.sourceEventId,
  });
  return {
    id: row.id,
    sector: row.sector,
    method: row.method,
    formulaVersion: row.formulaVersion,
    datasetCutoff,
    inputCount: row.inputCount,
    avgYield,
    avgDaysToSettle,
    defaultRate,
    sourceEventId: row.sourceEventId,
    previousFormulaVersion: row.previousFormulaVersion,
    superseded: row.superseded,
    contentHash: row.contentHash,
    integrityVerified: recomputed === row.contentHash,
    asOf: datasetCutoff ?? createdAt,
    calculatedAt: createdAt,
    methodologyVersion: row.formulaVersion,
    source: {
      dataset: BENCHMARK_SOURCE_DATASET,
      reference: row.id,
      datasetCutoff,
      eventId: row.sourceEventId,
    },
    createdAt,
  };
}

function isoOrNull(value: unknown): string | null {
  const date = asValidDate(value);
  return date ? date.toISOString() : null;
}

/** Stored decimals as two-place strings, whatever the driver returns. */
function fixed2(value: string | number): string {
  return new Decimal(String(value)).toFixed(2);
}

/** The row from the highest registered formula version. */
function pickPublished(rows: SectorBenchmark[]): SectorBenchmark | null {
  return (
    rows
      .filter((row) => getMethodology(row.formulaVersion) !== null)
      .sort((a, b) => compareFormulaVersions(b.formulaVersion, a.formulaVersion))[0] ?? null
  );
}

function settlementComparability(
  benchmark: SectorBenchmarkView | null
): InvoiceBenchmarkComparison["comparability"] {
  if (!benchmark) {
    return { realizedSettlementDays: false, reason: "No benchmark for this sector." };
  }
  if (benchmark.methodology.daysToSettleBasis !== "realized") {
    return {
      realizedSettlementDays: false,
      reason: `Formula version ${benchmark.methodology.formulaVersion} does not measure realized settlement days.`,
    };
  }
  return { realizedSettlementDays: true, reason: null };
}

function parseCutoff(raw: Date | string | undefined): Date | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const date = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw invalidValue("datasetCutoff must be a valid timestamp.");
  }
  return date;
}

function invalidValue(message: string): ServiceError {
  return new ServiceError("INVALID_BENCHMARK_VALUE", message, 422);
}

/** Contractual duration from creation to due date, in whole days. */
export function scheduledTenorDays(invoice: Pick<Invoice, "createdAt" | "dueDate">): number | null {
  const created = asValidDate(invoice.createdAt);
  const due = asValidDate(invoice.dueDate);
  if (!created || !due) return null;
  return wholeDaysBetween(created, due);
}

/**
 * Actual duration from creation to the recorded settlement moment, in whole
 * days. Returns null when the invoice has not settled or either timestamp is
 * invalid; invalid input never becomes a zero-day observation.
 */
export function realizedSettlementDays(
  invoice: Pick<Invoice, "createdAt">,
  settledAt: Date | null
): number | null {
  const created = asValidDate(invoice.createdAt);
  if (!created || !settledAt) return null;
  return wholeDaysBetween(created, settledAt);
}

function wholeDaysBetween(start: Date, end: Date): number | null {
  const days = (end.getTime() - start.getTime()) / MS_PER_DAY;
  if (!Number.isFinite(days) || days < 0) return null;
  return Math.round(days);
}

function asValidDate(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === "string" || typeof value === "number") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

export function createBenchmarkService(dataSource: DataSource): BenchmarkService {
  return new BenchmarkService(dataSource);
}
