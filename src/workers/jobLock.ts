import { dataSource } from "../src/config/data-source.js";

/**
 * PostgreSQL advisory lock guard for scheduled workers (#1056).
 * Only one API instance may run a given job at a time; locks are released in
 * a `finally` block so a crash does not block the job permanently.
 */
export async function withJobLock<T>(
  job: string,
  instanceId: string,
  run: () => Promise<T>,
): Promise<T | null> {
  const key = [...job].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) | 0, 0);
  const manager = dataSource.manager;

  const [locked] = await manager.query("SELECT pg_try_advisory_lock($1) AS locked", [key]);
  if (!locked?.locked) return null;

  try {
    await manager.query(
      `INSERT INTO job_runs (job, owner, last_run_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (job) DO UPDATE SET owner = $2, last_run_at = NOW()`,
      [job, instanceId],
    );
    return await run();
  } finally {
    await manager.query("SELECT pg_advisory_unlock($1)", [key]);
  }
}
