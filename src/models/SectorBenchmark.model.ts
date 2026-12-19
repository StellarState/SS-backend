import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from "typeorm";

/**
 * Current sector-level benchmark aggregates (#676), refreshed from
 * BenchmarkUpdated contract events.
 *
 * Since issue #893 there is one row per sector *and formula version*, so
 * values computed by different formulas never overwrite or blend with each
 * other. Reads publish the highest known formula version by default; every
 * value that was ever published is kept in sector_benchmark_snapshots.
 */
@Entity("sector_benchmarks")
@Index("idx_sector_benchmarks_sector_formula", ["sector", "formulaVersion"], { unique: true })
export class SectorBenchmark {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "varchar", length: 64 })
  sector!: string;

  @Column({ type: "varchar", length: 64, default: "legacy_unversioned" })
  method!: string;

  @Column({ name: "formula_version", type: "varchar", length: 16, default: "0" })
  formulaVersion!: string;

  /** Latest data the formula considered; null for legacy values. */
  @Column({ name: "dataset_cutoff", type: "timestamptz", nullable: true })
  datasetCutoff!: Date | null;

  /** Average yield (percentage) across the sector, e.g. "6.50". */
  @Column({ name: "avg_yield", type: "decimal", precision: 5, scale: 2, default: 0 })
  avgYield!: string;

  /** Average calendar days from listing to settlement. */
  @Column({ name: "avg_days_to_settle", type: "decimal", precision: 8, scale: 2, default: 0 })
  avgDaysToSettle!: string;

  /** Default rate as a percentage, e.g. "2.10". */
  @Column({ name: "default_rate", type: "decimal", precision: 5, scale: 2, default: 0 })
  defaultRate!: string;

  /** Number of inputs the formula aggregated (the snapshot's input_count). */
  @Column({ name: "sample_count", type: "integer", default: 0 })
  sampleCount!: number;

  @Column({ name: "last_event_id", type: "varchar", length: 128, nullable: true })
  lastEventId!: string | null;

  /** Snapshot that produced the current values. */
  @Column({ name: "snapshot_id", type: "uuid", nullable: true })
  snapshotId!: string | null;

  @CreateDateColumn({ name: "created_at" })
  createdAt!: Date;

  @UpdateDateColumn({ name: "updated_at" })
  updatedAt!: Date;
}
