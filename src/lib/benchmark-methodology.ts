import { createHash } from "crypto";
import { Decimal } from "decimal.js";

/**
 * Benchmark methodology registry (issue #893).
 *
 * Every published sector benchmark names the formula that produced it. A
 * formula version is only accepted once it is declared here, so values whose
 * meaning the API cannot describe are never published, and values produced by
 * different formulas are never stored in the same row.
 *
 * Adding a formula: add an entry with the next version number and a
 * regression fixture under tests/fixtures/benchmark-methodology. Never edit
 * the semantics of an existing version; publish a new one instead.
 */
export interface BenchmarkMethodology {
  formulaVersion: string;
  method: string;
  description: string;
  /**
   * How avg_days_to_settle was measured. Invoice comparisons only line up
   * with benchmarks measured on the same basis as the invoice side
   * (realized settlement, issue #778).
   */
  daysToSettleBasis: "realized" | "unspecified";
  /** Whether events must carry dataset_cutoff and input_count. */
  requiresProvenance: boolean;
}

/** Values published before versioning existed (or events without metadata). */
export const LEGACY_FORMULA_VERSION = "0";

export const BENCHMARK_METHODOLOGIES: Readonly<Record<string, BenchmarkMethodology>> =
  Object.freeze({
    "0": {
      formulaVersion: "0",
      method: "legacy_unversioned",
      description:
        "Published before methodology versioning (#893). The formula, dataset cutoff and input count were not recorded, so these values cannot be recomputed.",
      daysToSettleBasis: "unspecified",
      requiresProvenance: false,
    },
    "1": {
      formulaVersion: "1",
      method: "sample_mean",
      description:
        "Arithmetic means over the sector's invoices settled at or before dataset_cutoff: avg_yield is the mean discount rate, avg_days_to_settle the mean of creation-to-settlement days (#778), default_rate the defaulted share of input_count as a percentage. Values are rounded half-up to two decimals.",
      daysToSettleBasis: "realized",
      requiresProvenance: true,
    },
  });

export function getMethodology(formulaVersion: string): BenchmarkMethodology | null {
  return Object.prototype.hasOwnProperty.call(BENCHMARK_METHODOLOGIES, formulaVersion)
    ? BENCHMARK_METHODOLOGIES[formulaVersion]
    : null;
}

/** Orders formula versions numerically ("10" after "9"). */
export function compareFormulaVersions(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

const DECIMAL_TEXT = /^\d+(?:\.\d+)?$/;

/**
 * Normalizes a published metric to the stored precision (two decimals,
 * half-up) and enforces the column's range, so what is hashed is exactly
 * what is stored and read back.
 */
export function normalizeMetric(raw: unknown, field: string, maxIntegerDigits: number): string {
  const text = typeof raw === "number" ? String(raw) : raw;
  if (typeof text !== "string" || !DECIMAL_TEXT.test(text.trim())) {
    throw new Error(`${field} must be a non-negative decimal string.`);
  }
  const value = new Decimal(text.trim()).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  if (value.greaterThanOrEqualTo(new Decimal(10).pow(maxIntegerDigits))) {
    throw new Error(`${field} exceeds the supported range.`);
  }
  return value.toFixed(2);
}

export interface SnapshotContent {
  sector: string;
  formulaVersion: string;
  method: string;
  datasetCutoff: string | null;
  inputCount: number;
  avgYield: string;
  avgDaysToSettle: string;
  defaultRate: string;
  sourceEventId: string | null;
}

/**
 * Content hash of a snapshot. Anyone holding the snapshot fields can
 * recompute it to check that a historical value was not altered. The field
 * order and encoding are part of the contract: changing them breaks every
 * recorded hash (the regression fixtures guard this).
 */
export function computeSnapshotHash(content: SnapshotContent): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "sector-benchmark-snapshot/v1",
        content.sector,
        content.formulaVersion,
        content.method,
        content.datasetCutoff,
        content.inputCount,
        content.avgYield,
        content.avgDaysToSettle,
        content.defaultRate,
        content.sourceEventId,
      ])
    )
    .digest("hex");
}
