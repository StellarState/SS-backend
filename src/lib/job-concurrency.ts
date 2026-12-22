import type { DataSource, EntityManager } from "typeorm";

/**
 * Resource-intensive persisted background job families (issue #1014).
 *
 * Each job family enforces a shared concurrency ceiling across all API/worker
 * replicas using persisted claim/lease state in PostgreSQL, while keeping
 * separate lock scopes and budgets so saturation in one queue never stalls
 * another family.
 */
export type PersistedJobFamily = "document_export" | "notification_dispatch";

export interface JobFamilyConcurrencyBudget {
  readonly family: PersistedJobFamily;
  readonly table: string;
  readonly envVar: string;
  readonly defaultMaxConcurrent: number;
  readonly description: string;
}

export const PERSISTED_JOB_FAMILY_BUDGETS: Record<PersistedJobFamily, JobFamilyConcurrencyBudget> =
  {
    document_export: {
      family: "document_export",
      table: "document_export_jobs",
      envVar: "DOCUMENT_EXPORT_MAX_CONCURRENT",
      defaultMaxConcurrent: 2,
      description: "IPFS document fetches and streaming level-9 ZIP export jobs",
    },
    notification_dispatch: {
      family: "notification_dispatch",
      table: "notification_dispatch_jobs",
      envVar: "NOTIFICATION_DISPATCH_MAX_CONCURRENT",
      defaultMaxConcurrent: 4,
      description: "Invoice lifecycle investor fan-out notification delivery jobs",
    },
  };

export function resolveJobFamilyBudget(
  family: PersistedJobFamily,
  explicitOverride?: number
): number {
  if (explicitOverride !== undefined) {
    if (!Number.isSafeInteger(explicitOverride) || explicitOverride <= 0) {
      throw new Error(
        `Concurrency budget for job family "${family}" must be a positive safe integer.`
      );
    }
    return explicitOverride;
  }

  const budget = PERSISTED_JOB_FAMILY_BUDGETS[family];
  const raw = process.env[budget.envVar];
  if (raw === undefined || raw.trim() === "") {
    return budget.defaultMaxConcurrent;
  }

  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${budget.envVar} must be a positive safe integer.`);
  }
  return parsed;
}

const localFamilyLocks = new WeakMap<object, Map<PersistedJobFamily, Promise<void>>>();

/**
 * Serializes claim-and-budget checks for a single `family`.
 *
 * - On PostgreSQL, acquires a transaction-scoped advisory lock keyed by
 *   `job_family:<family>` across all connected replicas.
 * - On SQLite / test DataSources, serializes in-process per `(dataSource, family)`
 *   so SQLite's single connection never hits overlapping transaction errors and
 *   unrelated job families never contend with each other.
 */
export async function withFamilyClaimLock<T>(
  dataSource: DataSource,
  family: PersistedJobFamily,
  work: (manager?: EntityManager) => Promise<T>
): Promise<T> {
  const isPostgres =
    dataSource?.options?.type === "postgres" && typeof dataSource.transaction === "function";

  if (isPostgres) {
    return dataSource.transaction(async (manager) => {
      if (typeof manager.query === "function") {
        await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          `job_family:${family}`,
        ]);
      }
      return work(manager);
    });
  }

  const lockKey = (dataSource as unknown as object) ?? localFamilyLocks;
  let perSource = localFamilyLocks.get(lockKey);
  if (!perSource) {
    perSource = new Map<PersistedJobFamily, Promise<void>>();
    localFamilyLocks.set(lockKey, perSource);
  }

  const previous = perSource.get(family) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  perSource.set(
    family,
    previous.then(() => current)
  );

  await previous;
  try {
    return await work(undefined);
  } finally {
    release();
  }
}
