/**
 * Read-only PostgreSQL index-usage report for maintenance reviews (#1008).
 *
 * Reads from pg_stat_user_indexes / pg_stat_user_tables only: no schema
 * changes, no writes, and it never drops anything itself — it just
 * surfaces the numbers a maintainer needs to decide whether an index is
 * worth keeping.
 *
 *   ts-node -r tsconfig-paths/register scripts/index-usage-report.ts [--min-table-rows=1000] [--json]
 *
 * Output includes the stats' observation window (pg_stat_*'s counters are
 * cumulative since the last `pg_stat_reset()` or server restart, NOT since
 * index creation) so a low scan count is read correctly: it may mean the
 * index really is unused, or it may just mean stats were reset recently
 * and the index's typical workload hasn't run yet. Always check the
 * window before proposing a drop.
 */
import { dataSource } from "../src/config/database";

interface IndexUsageRow {
  schema_name: string;
  table_name: string;
  index_name: string;
  index_scans: string;
  index_size: string;
  index_size_bytes: string;
  table_rows_estimate: string;
  table_seq_scans: string;
  table_writes_estimate: string;
}

interface StatsWindowRow {
  stats_reset: Date | null;
  server_start: Date;
}

function parseArgs(argv: string[]) {
  const options = { minTableRows: 0, json: false };
  for (const arg of argv) {
    if (arg.startsWith("--min-table-rows=")) {
      options.minTableRows = parseInt(arg.split("=")[1] ?? "0", 10) || 0;
    } else if (arg === "--json") {
      options.json = true;
    }
  }
  return options;
}

async function getStatsWindow(): Promise<StatsWindowRow> {
  const [row] = (await dataSource.query(
    `SELECT stats_reset, pg_postmaster_start_time() AS server_start FROM pg_stat_database WHERE datname = current_database()`
  )) as StatsWindowRow[];
  return row;
}

async function getIndexUsage(minTableRows: number): Promise<IndexUsageRow[]> {
  return dataSource.query(
    `
    SELECT
      s.schemaname AS schema_name,
      s.relname AS table_name,
      s.indexrelname AS index_name,
      s.idx_scan AS index_scans,
      pg_size_pretty(pg_relation_size(s.indexrelid)) AS index_size,
      pg_relation_size(s.indexrelid) AS index_size_bytes,
      t.n_live_tup AS table_rows_estimate,
      t.seq_scan AS table_seq_scans,
      (t.n_tup_ins + t.n_tup_upd + t.n_tup_del) AS table_writes_estimate
    FROM pg_stat_user_indexes s
    JOIN pg_stat_user_tables t
      ON t.relid = s.relid
    WHERE t.n_live_tup >= $1
    ORDER BY s.idx_scan ASC, pg_relation_size(s.indexrelid) DESC
    `,
    [minTableRows]
  );
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  await dataSource.initialize();
  try {
    const [window, rows] = await Promise.all([
      getStatsWindow(),
      getIndexUsage(options.minTableRows),
    ]);

    const report = {
      observationWindow: {
        statsResetAt: window.stats_reset ? window.stats_reset.toISOString() : null,
        serverStartedAt: window.server_start.toISOString(),
        note: window.stats_reset
          ? "Counters are cumulative since statsResetAt (pg_stat_reset was called)."
          : "Counters are cumulative since serverStartedAt (no pg_stat_reset recorded) — a short-lived server or a recent restart can make a real index look unused.",
      },
      indexes: rows.map((row) => ({
        schema: row.schema_name,
        table: row.table_name,
        index: row.index_name,
        scans: Number(row.index_scans),
        sizeBytes: Number(row.index_size_bytes),
        sizePretty: row.index_size,
        tableRowsEstimate: Number(row.table_rows_estimate),
        tableSeqScans: Number(row.table_seq_scans),
        tableWritesEstimate: Number(row.table_writes_estimate),
      })),
    };

    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    console.log(
      `Observation window: since ${report.observationWindow.statsResetAt ?? report.observationWindow.serverStartedAt}`
    );
    console.log(report.observationWindow.note);
    console.log("");
    console.log("scans\tsize\ttable\tindex\ttable_rows\ttable_writes");
    for (const index of report.indexes) {
      console.log(
        `${index.scans}\t${index.sizePretty}\t${index.table}\t${index.index}\t${index.tableRowsEstimate}\t${index.tableWritesEstimate}`
      );
    }
    console.log("");
    console.log(
      "A low scan count does NOT by itself mean an index is safe to drop: check the observation window above, " +
        "confirm the window covers a representative period (not just since a recent deploy/restart), and check for " +
        "constraint-backing indexes (unique/PK) that protect data integrity regardless of read usage."
    );
  } finally {
    await dataSource.destroy();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
