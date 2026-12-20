import { promises as fs } from "fs";
import os from "os";
import path from "path";
import type { DataSource } from "typeorm";
import {
  PERSISTED_JOB_FAMILY_BUDGETS,
  resolveJobFamilyBudget,
  withFamilyClaimLock,
} from "../../src/lib/job-concurrency";
import {
  NotificationDispatcher,
  type DedupedNotification,
  type DedupedNotificationStore,
} from "../../src/lib/notification-dispatcher";
import { InMemoryNotificationJobStore } from "../../src/lib/notification-job-store";
import { DocumentExportJob } from "../../src/models/DocumentExportJob.model";
import { Investment } from "../../src/models/Investment.model";
import { Invoice } from "../../src/models/Invoice.model";
import { InvoiceDocument } from "../../src/models/InvoiceDocument.model";
import { NotificationDispatchJob } from "../../src/models/NotificationDispatchJob.model";
import { User } from "../../src/models/User.model";
import type { AppLogger } from "../../src/observability/logger";
import { DocumentExportService } from "../../src/services/document-export.service";
import { TypeOrmNotificationJobStore } from "../../src/services/notification-job-store.service";
import { KYCStatus } from "../../src/types/enums";

const silentLogger: AppLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 4000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for async condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Shared QueryBuilder-capable fake repository for `DocumentExportJob` so
 * multiple `DocumentExportService` replicas share durable claim & lease state.
 */
function createSharedExportDataSource(tempState: {
  jobs: DocumentExportJob[];
  invoices: Invoice[];
  users: User[];
  documents: InvoiceDocument[];
}): DataSource {
  let seq = 0;

  const jobRepo = {
    create: (input: Partial<DocumentExportJob>) => Object.assign(new DocumentExportJob(), input),
    save: async (job: DocumentExportJob) => {
      job.createdAt ??= new Date(Date.now() + ++seq);
      job.updatedAt = new Date();
      const idx = tempState.jobs.findIndex((existing) => existing.id === job.id);
      if (idx >= 0) {
        tempState.jobs[idx] = job;
      } else {
        tempState.jobs.push(job);
      }
      return job;
    },
    findOneBy: async (criteria: Record<string, unknown>) =>
      tempState.jobs.find((job) =>
        Object.entries(criteria).every(([k, v]) => job[k as keyof DocumentExportJob] === v)
      ) ?? null,
    findOneByOrFail: async (criteria: Record<string, unknown>) => {
      const found = await jobRepo.findOneBy(criteria);
      if (!found) throw new Error("Export job not found");
      return found;
    },
    find: async () => [...tempState.jobs],
    update: async (criteria: Record<string, unknown>, changes: Partial<DocumentExportJob>) => {
      const job = tempState.jobs.find((candidate) =>
        Object.entries(criteria).every(([k, v]) => candidate[k as keyof DocumentExportJob] === v)
      );
      if (!job) return { affected: 0 };
      Object.assign(job, changes, { updatedAt: new Date() });
      return { affected: 1 };
    },
    delete: async (criteria: Record<string, unknown>) => {
      const idx = tempState.jobs.findIndex((candidate) => candidate.id === criteria.id);
      if (idx < 0) return { affected: 0 };
      tempState.jobs.splice(idx, 1);
      return { affected: 1 };
    },
    createQueryBuilder: () => {
      let mode: "queued" | "running" = "queued";
      let now = new Date();
      const qb = {
        where: (sql: string, params: Record<string, unknown>) => {
          if (sql.includes(":queued")) {
            mode = "queued";
          } else if (sql.includes(":running")) {
            mode = "running";
            now = (params.now as Date) ?? new Date();
          }
          return qb;
        },
        orderBy: () => qb,
        addOrderBy: () => qb,
        take: () => qb,
        getOne: async () => {
          const filtered = tempState.jobs
            .filter((j) => j.status === "queued")
            .sort(
              (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)
            );
          return filtered[0] ?? null;
        },
        getCount: async () => {
          if (mode !== "running") {
            return tempState.jobs.filter((j) => j.status === "queued").length;
          }
          return tempState.jobs.filter(
            (j) =>
              j.status === "running" &&
              (j.leaseExpiresAt === null || j.leaseExpiresAt.getTime() > now.getTime())
          ).length;
        },
      };
      return qb;
    },
  };

  return {
    options: { type: "sqlite" },
    getRepository: (entity: unknown) => {
      if (entity === DocumentExportJob) return jobRepo;
      if (entity === Invoice) {
        return {
          findOneBy: async ({ id }: { id: string }) =>
            tempState.invoices.find((inv) => inv.id === id) ?? null,
        };
      }
      if (entity === User) {
        return {
          findOneBy: async ({ id }: { id: string }) =>
            tempState.users.find((u) => u.id === id) ?? null,
        };
      }
      if (entity === Investment) {
        return { exists: async () => false };
      }
      if (entity === InvoiceDocument) {
        return {
          find: async ({ where }: { where: { invoiceId: string } }) =>
            tempState.documents.filter((doc) => doc.invoiceId === where.invoiceId),
        };
      }
      throw new Error(`Unexpected repository lookup: ${String(entity)}`);
    },
  } as unknown as DataSource;
}

/**
 * Shared QueryBuilder-capable fake `NotificationDispatchJob` DataSource to verify
 * `TypeOrmNotificationJobStore.claimDue` global ceiling SQL filtering across workers.
 */
function createSharedNotificationDataSource(): {
  dataSource: DataSource;
  rows: NotificationDispatchJob[];
} {
  const rows: NotificationDispatchJob[] = [];

  const repo = {
    findOneBy: async (criteria: Record<string, unknown>) =>
      rows.find((row) =>
        Object.entries(criteria).every(([k, v]) => row[k as keyof NotificationDispatchJob] === v)
      ) ?? null,
    createQueryBuilder: () => {
      let queryMode: "live_active" | "due_candidates" | "count_active" = "due_candidates";
      let actionMode: "select" | "insert" | "update" = "select";
      let insertValues: Partial<NotificationDispatchJob> | null = null;
      let updateValues: Record<string, unknown> = {};
      let targetEventId: string | null = null;
      let nowParam = new Date();
      let cutoffParam = new Date();
      let takeLimit = Infinity;

      const qb = {
        insert: () => {
          actionMode = "insert";
          return qb;
        },
        into: () => qb,
        values: (vals: Partial<NotificationDispatchJob>) => {
          insertValues = vals;
          return qb;
        },
        orIgnore: () => qb,
        update: () => {
          actionMode = "update";
          return qb;
        },
        set: (vals: Record<string, unknown>) => {
          updateValues = vals;
          return qb;
        },
        where: (sql: string, params: Record<string, unknown> = {}) => {
          if (sql.includes("claimedAt > :cutoff")) {
            queryMode = "live_active";
            cutoffParam = params.cutoff as Date;
          } else if (sql.includes("statuses")) {
            queryMode = "count_active";
          } else if (sql.includes("event_id = :eventId")) {
            targetEventId = params.eventId as string;
          } else if (sql.includes("nextAttemptAt <= :now")) {
            queryMode = "due_candidates";
            nowParam = params.now as Date;
            cutoffParam = params.cutoff as Date;
          }
          return qb;
        },
        andWhere: (_sql: string, params: Record<string, unknown> = {}) => {
          nowParam = (params.now as Date) ?? nowParam;
          cutoffParam = (params.cutoff as Date) ?? cutoffParam;
          return qb;
        },
        orderBy: () => qb,
        take: (limit: number) => {
          takeLimit = limit;
          return qb;
        },
        getCount: async () => {
          if (queryMode === "live_active") {
            return rows.filter(
              (r) =>
                r.status === "processing" &&
                r.claimedAt !== null &&
                r.claimedAt.getTime() > cutoffParam.getTime()
            ).length;
          }
          return rows.filter((r) => r.status === "pending" || r.status === "processing").length;
        },
        getMany: async () => {
          return rows
            .filter(
              (r) =>
                (r.status === "pending" && r.nextAttemptAt.getTime() <= nowParam.getTime()) ||
                (r.status === "processing" &&
                  r.claimedAt !== null &&
                  r.claimedAt.getTime() <= cutoffParam.getTime())
            )
            .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime())
            .slice(0, takeLimit);
        },
        execute: async () => {
          if (actionMode === "insert" && insertValues) {
            if (!rows.some((r) => r.eventId === insertValues!.eventId)) {
              const row = Object.assign(new NotificationDispatchJob(), {
                ...insertValues,
                createdAt: new Date(),
                updatedAt: new Date(),
              });
              rows.push(row);
            }
            return { affected: 1 };
          }
          if (actionMode === "update" && targetEventId) {
            const target = rows.find(
              (r) =>
                r.eventId === targetEventId &&
                ((r.status === "pending" && r.nextAttemptAt.getTime() <= nowParam.getTime()) ||
                  (r.status === "processing" &&
                    r.claimedAt !== null &&
                    r.claimedAt.getTime() <= cutoffParam.getTime()))
            );
            if (!target) return { affected: 0 };
            for (const [key, val] of Object.entries(updateValues)) {
              if (key === "attempts" && typeof val === "function") {
                target.attempts += 1;
              } else {
                (target as unknown as Record<string, unknown>)[key] = val;
              }
            }
            return { affected: 1 };
          }
          return { affected: 0 };
        },
      };
      return qb;
    },
  };

  const dataSource = {
    options: { type: "sqlite" },
    getRepository: (entity: unknown) => {
      if (entity === NotificationDispatchJob) return repo;
      throw new Error(`Unexpected repository lookup: ${String(entity)}`);
    },
  } as unknown as DataSource;

  return { dataSource, rows };
}

describe("Global concurrency ceilings across replicas (issue #1014)", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "job-concurrency-"));
  });

  afterEach(async () => {
    delete process.env.DOCUMENT_EXPORT_MAX_CONCURRENT;
    delete process.env.NOTIFICATION_DISPATCH_MAX_CONCURRENT;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe("job family budgets", () => {
    it("defines separate default budgets and honours positive integer overrides", () => {
      expect(PERSISTED_JOB_FAMILY_BUDGETS.document_export.defaultMaxConcurrent).toBe(2);
      expect(PERSISTED_JOB_FAMILY_BUDGETS.notification_dispatch.defaultMaxConcurrent).toBe(4);

      expect(resolveJobFamilyBudget("document_export")).toBe(2);
      expect(resolveJobFamilyBudget("notification_dispatch")).toBe(4);

      process.env.DOCUMENT_EXPORT_MAX_CONCURRENT = "3";
      process.env.NOTIFICATION_DISPATCH_MAX_CONCURRENT = "6";
      expect(resolveJobFamilyBudget("document_export")).toBe(3);
      expect(resolveJobFamilyBudget("notification_dispatch")).toBe(6);

      expect(resolveJobFamilyBudget("document_export", 1)).toBe(1);
      expect(() => resolveJobFamilyBudget("document_export", 0)).toThrow(/positive safe integer/i);
      process.env.DOCUMENT_EXPORT_MAX_CONCURRENT = "-2";
      expect(() => resolveJobFamilyBudget("document_export")).toThrow(/positive safe integer/i);
    });

    it("uses independent family-scoped advisory locks on postgres and non-postgres sources", async () => {
      const lockedScopes: string[] = [];
      const pgLikeDataSource = {
        options: { type: "postgres" },
        transaction: async <T>(
          fn: (manager: { query: (sql: string, params: string[]) => Promise<void> }) => Promise<T>
        ) =>
          fn({
            query: async (_sql: string, params: string[]) => {
              lockedScopes.push(params[0]);
            },
          }),
      } as unknown as DataSource;

      await withFamilyClaimLock(pgLikeDataSource, "document_export", async () => undefined);
      await withFamilyClaimLock(pgLikeDataSource, "notification_dispatch", async () => undefined);

      expect(lockedScopes).toEqual([
        "job_family:document_export",
        "job_family:notification_dispatch",
      ]);

      // Holding one family's local lock must not block the unrelated family.
      const localDs = { options: { type: "sqlite" } } as unknown as DataSource;
      const blocker = createDeferred<void>();
      let otherFamilyCompleted = false;
      const blockedExport = withFamilyClaimLock(localDs, "document_export", () => blocker.promise);
      await withFamilyClaimLock(localDs, "notification_dispatch", async () => {
        otherFamilyCompleted = true;
      });
      expect(otherFamilyCompleted).toBe(true);
      blocker.resolve();
      await blockedExport;
    });
  });

  describe("notification_dispatch global concurrency ceiling", () => {
    it("caps simultaneous TypeOrmNotificationJobStore claims across racing workers and ignores expired leases", async () => {
      const now = new Date("2026-12-18T12:00:00.000Z");
      const { dataSource } = createSharedNotificationDataSource();
      const storeA = new TypeOrmNotificationJobStore(dataSource);
      const storeB = new TypeOrmNotificationJobStore(dataSource);

      for (let i = 1; i <= 5; i++) {
        await storeA.create({
          eventId: `evt-${i}`,
          event: {
            kind: "funded",
            invoice: { id: `inv-${i}`, sellerId: "seller-1", invoiceNumber: `INV-${i}` },
          },
          nextAttemptAt: new Date(now.getTime() - 100 + i),
        });
      }

      const [claimedA, claimedB] = await Promise.all([
        storeA.claimDue({
          workerId: "replica-a",
          now,
          limit: 4,
          leaseMs: 60_000,
          maxGlobalActive: 2,
        }),
        storeB.claimDue({
          workerId: "replica-b",
          now,
          limit: 4,
          leaseMs: 60_000,
          maxGlobalActive: 2,
        }),
      ]);

      expect(claimedA.length + claimedB.length).toBe(2);

      const blockedClaim = await storeA.claimDue({
        workerId: "replica-c",
        now,
        limit: 4,
        leaseMs: 60_000,
        maxGlobalActive: 2,
      });
      expect(blockedClaim).toHaveLength(0);

      // Expired processing claims free budget capacity instead of stalling the cluster.
      const afterLeaseExpiry = new Date(now.getTime() + 61_000);
      const reclaimed = await storeB.claimDue({
        workerId: "replica-b",
        now: afterLeaseExpiry,
        limit: 4,
        leaseMs: 60_000,
        maxGlobalActive: 2,
      });
      expect(reclaimed).toHaveLength(2);
    });

    it("bounds total in-flight deliveries across multiple NotificationDispatcher replicas", async () => {
      const sharedJobs = new InMemoryNotificationJobStore();
      let inFlight = 0;
      let peakInFlight = 0;
      const gates: Array<ReturnType<typeof createDeferred<void>>> = [];

      const deliveryStore: DedupedNotificationStore = {
        insertIgnoringDuplicates: async (_entries: DedupedNotification[]) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          const gate = createDeferred<void>();
          gates.push(gate);
          try {
            await gate.promise;
          } finally {
            inFlight -= 1;
          }
        },
      };

      // Each replica allows per-process concurrency=3 (6 total), while the shared
      // family ceiling globalConcurrency=2 bounds total active jobs across replicas.
      const replicaA = new NotificationDispatcher({
        store: deliveryStore,
        investors: { findInvestorIds: async () => ["inv-1"] },
        jobs: sharedJobs,
        logger: silentLogger,
        concurrency: 3,
        globalConcurrency: 2,
        saturatedPollMs: 15,
        workerId: "replica-a",
      });
      const replicaB = new NotificationDispatcher({
        store: deliveryStore,
        investors: { findInvestorIds: async () => ["inv-1"] },
        jobs: sharedJobs,
        logger: silentLogger,
        concurrency: 3,
        globalConcurrency: 2,
        saturatedPollMs: 15,
        workerId: "replica-b",
        autoDispatch: false,
      });

      for (let i = 1; i <= 5; i++) {
        await replicaA.enqueue({
          kind: "funded",
          invoice: { id: `inv-${i}`, sellerId: "seller-1", invoiceNumber: `INV-${i}` },
        });
      }

      const recoverB = replicaB.recover();
      await waitFor(() => gates.length === 2);
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(peakInFlight).toBe(2);
      expect(inFlight).toBe(2);

      const drainA = replicaA.drain();
      await recoverB;
      while ((await sharedJobs.countActive()) > 0) {
        while (gates.length > 0) {
          gates.shift()!.resolve();
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      await drainA;

      expect(peakInFlight).toBe(2);
      expect(await sharedJobs.countActive()).toBe(0);
    });
  });

  describe("document_export global concurrency ceiling and family isolation", () => {
    function buildExportReplicas(maxConcurrentJobs: number) {
      const invoiceId = "11111111-1111-4111-8111-111111111111";
      const userId = "22222222-2222-4222-8222-222222222222";
      const jobs: DocumentExportJob[] = [];
      const sharedDs = createSharedExportDataSource({
        jobs,
        invoices: [{ id: invoiceId, sellerId: userId, invoiceNumber: "INV-1" } as Invoice],
        users: [{ id: userId, kycStatus: KYCStatus.APPROVED } as User],
        documents: [
          {
            id: "doc-1",
            invoiceId,
            cid: "cid-1",
            docType: "invoice",
            filename: "doc.pdf",
            mimeType: "application/pdf",
            createdAt: new Date("2026-01-01T00:00:00Z"),
          } as InvoiceDocument,
        ],
      });

      let inFlight = 0;
      let peakInFlight = 0;
      const gates: Array<ReturnType<typeof createDeferred<Buffer>>> = [];

      const makeReplica = () =>
        new DocumentExportService({
          dataSource: sharedDs,
          ipfsService: {
            fetchFile: jest.fn(async () => {
              inFlight += 1;
              peakInFlight = Math.max(peakInFlight, inFlight);
              const gate = createDeferred<Buffer>();
              gates.push(gate);
              try {
                return await gate.promise;
              } finally {
                inFlight -= 1;
              }
            }),
          } as never,
          tempDir,
          signingSecret: "secret",
          urlTtlMinutes: 10,
          maxConcurrentJobs,
          queuePollMs: 15,
          logger: silentLogger,
        });

      return {
        invoiceId,
        userId,
        jobs,
        replicaA: makeReplica(),
        replicaB: makeReplica(),
        getStats: () => ({ inFlight, peakInFlight }),
        gates,
      };
    }

    it("caps concurrent document exports across replicas and drains queued backlog", async () => {
      const ctx = buildExportReplicas(2);

      const jobIds: string[] = [];
      jobIds.push((await ctx.replicaA.requestExport(ctx.invoiceId, ctx.userId)).jobId);
      jobIds.push((await ctx.replicaB.requestExport(ctx.invoiceId, ctx.userId)).jobId);
      jobIds.push((await ctx.replicaA.requestExport(ctx.invoiceId, ctx.userId)).jobId);
      jobIds.push((await ctx.replicaB.requestExport(ctx.invoiceId, ctx.userId)).jobId);

      try {
        await waitFor(() => ctx.gates.length === 2);
        await new Promise((resolve) => setTimeout(resolve, 40));

        expect(ctx.getStats().peakInFlight).toBe(2);
        expect(ctx.getStats().inFlight).toBe(2);

        const statusesWhileSaturated = await Promise.all(
          jobIds.map((id) => ctx.replicaA.getJobStatus(id, ctx.userId))
        );
        expect(statusesWhileSaturated.filter((j) => j?.status === "running")).toHaveLength(2);
        expect(statusesWhileSaturated.filter((j) => j?.status === "queued")).toHaveLength(2);

        for (let step = 0; step < 30; step++) {
          while (ctx.gates.length > 0) {
            ctx.gates.shift()!.resolve(Buffer.from("pdf-data"));
          }
          const current = await Promise.all(
            jobIds.map((id) => ctx.replicaA.getJobStatus(id, ctx.userId))
          );
          if (current.every((j) => j?.status === "completed")) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }

        const completed = await Promise.all(
          jobIds.map((id) => ctx.replicaA.getJobStatus(id, ctx.userId))
        );
        expect(completed.every((j) => j?.status === "completed")).toBe(true);
        expect(ctx.getStats().peakInFlight).toBe(2);
      } finally {
        ctx.replicaA.stopQueueProcessing();
        ctx.replicaB.stopQueueProcessing();
      }
    });

    it("ignores expired running leases when computing live export budget", async () => {
      const ctx = buildExportReplicas(1);
      ctx.jobs.push(
        Object.assign(new DocumentExportJob(), {
          id: "exp_stale_crashed_replica",
          invoiceId: ctx.invoiceId,
          requesterId: ctx.userId,
          status: "running",
          progress: 50,
          totalDocuments: 2,
          processedDocuments: 1,
          zipPath: path.join(tempDir, "exp_stale_crashed_replica.zip"),
          leaseOwner: "dead-replica",
          leaseExpiresAt: new Date(Date.now() - 60_000),
          createdAt: new Date(Date.now() - 120_000),
          updatedAt: new Date(Date.now() - 60_000),
        })
      );

      try {
        const { jobId } = await ctx.replicaA.requestExport(ctx.invoiceId, ctx.userId);
        await waitFor(() => ctx.gates.length === 1);
        ctx.gates.shift()!.resolve(Buffer.from("fresh-data"));
        await waitFor(
          async () => (await ctx.replicaA.getJobStatus(jobId, ctx.userId))?.status === "completed"
        );
      } finally {
        ctx.replicaA.stopQueueProcessing();
        ctx.replicaB.stopQueueProcessing();
      }
    });

    it("keeps unrelated job families progressing when one queue is saturated", async () => {
      const ctx = buildExportReplicas(1);
      const deliveredNotifications: string[] = [];
      const notificationJobs = new InMemoryNotificationJobStore();
      const notificationDispatcher = new NotificationDispatcher({
        store: {
          insertIgnoringDuplicates: async (entries) => {
            for (const entry of entries) deliveredNotifications.push(entry.dedupeKey);
          },
        },
        investors: { findInvestorIds: async () => ["inv-1"] },
        jobs: notificationJobs,
        logger: silentLogger,
        globalConcurrency: 2,
      });

      const export1 = (await ctx.replicaA.requestExport(ctx.invoiceId, ctx.userId)).jobId;
      const export2 = (await ctx.replicaA.requestExport(ctx.invoiceId, ctx.userId)).jobId;

      try {
        await waitFor(() => ctx.gates.length === 1);
        expect((await ctx.replicaA.getJobStatus(export2, ctx.userId))?.status).toBe("queued");

        await notificationDispatcher.enqueue({
          kind: "funded",
          invoice: { id: "inv-isolated-1", sellerId: "seller-1", invoiceNumber: "INV-ISO-1" },
        });
        await notificationDispatcher.drain();

        expect(deliveredNotifications).toHaveLength(2);
        expect((await ctx.replicaA.getJobStatus(export1, ctx.userId))?.status).toBe("running");

        while (ctx.gates.length > 0) ctx.gates.shift()!.resolve(Buffer.from("ok"));
        await waitFor(async () => {
          while (ctx.gates.length > 0) ctx.gates.shift()!.resolve(Buffer.from("ok"));
          return (await ctx.replicaA.getJobStatus(export2, ctx.userId))?.status === "completed";
        });

        // Reverse check: saturate notification_dispatch while document_export still completes.
        const notifGate = createDeferred<void>();
        const blockedJobs = new InMemoryNotificationJobStore();
        const saturatedNotif = new NotificationDispatcher({
          store: {
            insertIgnoringDuplicates: async () => {
              await notifGate.promise;
            },
          },
          investors: { findInvestorIds: async () => ["inv-1"] },
          jobs: blockedJobs,
          logger: silentLogger,
          concurrency: 1,
          globalConcurrency: 1,
          saturatedPollMs: 15,
        });

        await saturatedNotif.enqueue({
          kind: "funded",
          invoice: { id: "inv-sat-1", sellerId: "seller-1", invoiceNumber: "INV-SAT-1" },
        });
        await saturatedNotif.enqueue({
          kind: "settled",
          invoice: { id: "inv-sat-2", sellerId: "seller-1", invoiceNumber: "INV-SAT-2" },
        });

        const export3 = (await ctx.replicaA.requestExport(ctx.invoiceId, ctx.userId)).jobId;
        await waitFor(async () => {
          while (ctx.gates.length > 0) ctx.gates.shift()!.resolve(Buffer.from("ok"));
          return (await ctx.replicaA.getJobStatus(export3, ctx.userId))?.status === "completed";
        });
        expect(await blockedJobs.countActive()).toBe(2);

        notifGate.resolve();
        await saturatedNotif.drain();
        expect(await blockedJobs.countActive()).toBe(0);
      } finally {
        ctx.replicaA.stopQueueProcessing();
        ctx.replicaB.stopQueueProcessing();
      }
    });
  });
});
