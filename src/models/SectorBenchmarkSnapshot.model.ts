import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index } from "typeorm";

/**
 * Append-only record of every published sector benchmark (issue #893).
 *
 * A snapshot captures the values together with the methodology that produced
 * them (method, formula version, dataset cutoff, input count) and a content
 * hash, so a historical benchmark can be reproduced and verified after later
 * formula or sample changes. Rows are never updated; the database rejects
 * UPDATEs (see migration 1797600000000).
 */
@Entity("sector_benchmark_snapshots")
@Index("idx_sector_benchmark_snapshots_sector_created", ["sector", "createdAt"])
export class SectorBenchmarkSnapshot {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "varchar", length: 64 })
  sector!: string;

  @Column({ type: "varchar", length: 64 })
  method!: string;

  @Column({ name: "formula_version", type: "varchar", length: 16 })
  formulaVersion!: string;

  /** Latest data the formula considered; null for legacy snapshots. */
  @Column({ name: "dataset_cutoff", type: "timestamptz", nullable: true })
  datasetCutoff!: Date | null;

  @Column({ name: "input_count", type: "integer" })
  inputCount!: number;

  @Column({ name: "avg_yield", type: "decimal", precision: 5, scale: 2 })
  avgYield!: string;

  @Column({ name: "avg_days_to_settle", type: "decimal", precision: 8, scale: 2 })
  avgDaysToSettle!: string;

  @Column({ name: "default_rate", type: "decimal", precision: 5, scale: 2 })
  defaultRate!: string;

  @Column({ name: "source_event_id", type: "varchar", length: 128, nullable: true })
  @Index("uq_sector_benchmark_snapshots_source_event", { unique: true })
  sourceEventId!: string | null;

  /**
   * Formula version the sector was published under when this snapshot was
   * recorded, when it differs from this one: the audit marker of a
   * methodology change. Null otherwise.
   */
  @Column({ name: "previous_formula_version", type: "varchar", length: 16, nullable: true })
  previousFormulaVersion!: string | null;

  /** True when this snapshot was not applied because a newer cutoff exists. */
  @Column({ type: "boolean", default: false })
  superseded!: boolean;

  @Column({ name: "content_hash", type: "varchar", length: 64 })
  contentHash!: string;

  @CreateDateColumn({ name: "created_at", type: "timestamptz" })
  createdAt!: Date;
}
