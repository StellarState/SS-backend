# Benchmark methodology versioning (issue #893)

Sector benchmarks (`GET /api/v1/benchmarks/:sector`) are published from
`BenchmarkUpdated` contract events. Every published value names the formula
that produced it, so it can be reproduced and compared after the formula or
the sample changes.

## What is recorded

Each event becomes an immutable row in `sector_benchmark_snapshots`:

| Field | Meaning |
| --- | --- |
| `method`, `formula_version` | The registered formula (see below). |
| `dataset_cutoff` | The latest data the formula considered. |
| `input_count` | How many inputs it aggregated. |
| `avg_yield`, `avg_days_to_settle`, `default_rate` | The values, normalized to two decimals (half-up). |
| `source_event_id` | The contract event; replaying it is a no-op. |
| `previous_formula_version` | The formula the sector was published under when this snapshot arrived, if different: the audit marker of a methodology change. |
| `superseded` | Recorded, but not published, because a later dataset cutoff was already live. |
| `content_hash` | SHA-256 over the fields above (`computeSnapshotHash`). Reads report `integrityVerified`. |

A database trigger rejects `UPDATE`s on snapshots. `sector_benchmarks` holds the
current value per **sector and formula version**; a formula never overwrites or
blends with another formula's values.

## Formula registry

Formulas live in `src/lib/benchmark-methodology.ts` and are listed at
`GET /api/v1/benchmarks/methodologies`.

| Version | Method | Notes |
| --- | --- | --- |
| `0` | `legacy_unversioned` | Values published before versioning, or events without metadata. Cutoff and input count were not recorded. |
| `1` | `sample_mean` | Means over invoices settled by `dataset_cutoff`; days-to-settle is realized settlement (#778). Requires `datasetCutoff` and `inputCount`. |

Events naming an unregistered version, or a method that does not match their
version, are rejected (`422`). Reads return the highest registered version
unless `?formula_version=` asks for another.

Invoice comparisons (`GET /api/v1/invoices/:id/benchmark`) report
`comparability.realizedSettlementDays: false` when the benchmark's formula did
not measure realized settlement days.

## Valuation metadata (issue #1022)

Every benchmark response (current sector values, invoice comparisons and snapshots) carries the same valuation metadata alongside the existing numeric fields:

| Field | Meaning |
| --- | --- |
| `asOf` | Stable as-of timestamp of the source data. Equal to `datasetCutoff` when recorded; for legacy values without a cutoff it falls back to `calculatedAt`. |
| `calculatedAt` | Timestamp of the immutable snapshot that calculated the value. |
| `methodologyVersion` | Registered formula version that produced the value (same as `methodology.formulaVersion`). |
| `source.dataset` | Logical source dataset (`invoice_settlements`). |
| `source.reference` | Snapshot id that produced the value, when one exists. |
| `source.datasetCutoff` | Latest source data timestamp considered, when recorded. |
| `source.eventId` | `BenchmarkUpdated` event that published the value, when recorded. |

`asOf` never claims freshness beyond the data: when a dataset cutoff is recorded it is used as the as-of timestamp, not the cache or response time. Cached current-benchmark and invoice-comparison responses store the view computed from the underlying snapshot, so repeated reads return the same `asOf`, `calculatedAt`, `methodologyVersion` and `source` until a new event invalidates the cache.

## Changing a formula

1. Never change what an existing version means. Add the next version to
   `BENCHMARK_METHODOLOGIES` with its method and description.
2. Add a regression fixture in `tests/fixtures/benchmark-methodology/` with the
   events, the expected published values and the pinned snapshot hashes. The
   test suite fails if a registered version has no fixture.
3. Have the contract emit the new `formulaVersion`, `method`, `datasetCutoff`
   and `inputCount`. Sectors switch to the new version as its events arrive;
   the old version's values stay readable with `?formula_version=`.
