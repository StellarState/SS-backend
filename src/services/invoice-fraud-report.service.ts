import { createHash, randomUUID } from "crypto";
import { ServiceError } from "../utils/service-error";

export type FraudReportStatus = "active" | "resolved" | "dismissed";

export type FraudReportHistoryAction = "created" | "updated" | "duplicate_retry" | "status_changed";

export interface FraudReportHistoryEntry {
  readonly id: string;
  readonly reportId: string;
  readonly action: FraudReportHistoryAction;
  readonly actor: string;
  readonly timestamp: string;
  readonly details: string | null;
  readonly evidenceUrls: ReadonlyArray<string>;
}

export interface InvoiceFraudReport {
  id: string;
  identityKey: string;
  reporterId: string;
  invoiceId: string;
  issuerId: string | null;
  rawReason: string;
  normalizedReason: string;
  details: string | null;
  evidenceUrls: string[];
  status: FraudReportStatus;
  duplicateAttempts: number;
  createdAt: string;
  updatedAt: string;
}

export interface SubmitFraudReportInput {
  reporterId: string;
  invoiceId: string;
  issuerId?: string | null;
  reason: string;
  details?: string | null;
  evidenceUrls?: string[];
}

export interface SubmitFraudReportResult {
  report: InvoiceFraudReport;
  created: boolean;
  deduplicated: boolean;
  updated: boolean;
  alertEmitted: boolean;
}

export interface FraudReportAlert {
  reportId: string;
  invoiceId: string;
  issuerId: string | null;
  reporterId: string;
  normalizedReason: string;
  createdAt: string;
}

export interface InvoiceFraudAggregate {
  invoiceId: string;
  activeCount: number;
  totalCount: number;
  duplicateSuppressedCount: number;
  uniqueReporters: number;
  reasons: string[];
}

export interface FraudReportAdminSummary {
  reports: InvoiceFraudReport[];
  aggregates: {
    totalReports: number;
    totalActiveReports: number;
    totalDuplicateSuppressed: number;
    uniqueReporters: number;
    byInvoice: InvoiceFraudAggregate[];
    byReason: Record<string, number>;
  };
}

export function normalizeFraudReason(reason: string): string {
  return reason
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildFraudReportIdentityKey(
  reporterId: string,
  invoiceId: string,
  normalizedReason: string
): string {
  return createHash("sha256")
    .update(`${reporterId.trim().toLowerCase()}::${invoiceId.trim()}::${normalizedReason}`)
    .digest("hex");
}

function normalizeEvidenceUrls(urls?: string[]): string[] {
  if (!urls || urls.length === 0) {
    return [];
  }
  return Array.from(new Set(urls.map((u) => u.trim()).filter(Boolean)));
}

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export interface InvoiceFraudReportServiceDependencies {
  onAlert?: (alert: FraudReportAlert) => Promise<void> | void;
  now?: () => Date;
}

/**
 * Deduplicates active invoice fraud reports by (reporterId, invoiceId,
 * normalizedReason), preserves append-only report history & updates, prevents
 * duplicate alerts, serializes concurrent submissions, and produces admin
 * aggregate counts.
 */
export class InvoiceFraudReportService {
  private readonly reportsById = new Map<string, InvoiceFraudReport>();
  private readonly activeByIdentity = new Map<string, string>();
  private readonly historyByReportId = new Map<string, FraudReportHistoryEntry[]>();
  private readonly inFlightLocks = new Map<string, Promise<unknown>>();
  private readonly onAlert?: (alert: FraudReportAlert) => Promise<void> | void;
  private readonly now: () => Date;

  constructor(deps: InvoiceFraudReportServiceDependencies = {}) {
    this.onAlert = deps.onAlert;
    this.now = deps.now ?? (() => new Date());
  }

  async submitReport(input: SubmitFraudReportInput): Promise<SubmitFraudReportResult> {
    const reporterId = input.reporterId?.trim();
    const invoiceId = input.invoiceId?.trim();
    const rawReason = input.reason?.trim();

    if (!reporterId) {
      throw new ServiceError("INVALID_FRAUD_REPORT", "reporterId is required.", 400);
    }
    if (!invoiceId) {
      throw new ServiceError("INVALID_FRAUD_REPORT", "invoiceId is required.", 400);
    }
    if (!rawReason) {
      throw new ServiceError("INVALID_FRAUD_REPORT", "reason is required.", 400);
    }

    const normalizedReason = normalizeFraudReason(rawReason);
    if (!normalizedReason) {
      throw new ServiceError(
        "INVALID_FRAUD_REPORT",
        "reason must contain at least one alphanumeric character.",
        400
      );
    }

    const identityKey = buildFraudReportIdentityKey(reporterId, invoiceId, normalizedReason);

    return this.withIdentityLock(identityKey, async () => {
      const nowIso = this.now().toISOString();
      const details = input.details?.trim() || null;
      const evidenceUrls = normalizeEvidenceUrls(input.evidenceUrls);

      const existingId = this.activeByIdentity.get(identityKey);
      if (existingId) {
        const existing = this.reportsById.get(existingId);
        if (existing && existing.status === "active") {
          existing.duplicateAttempts += 1;

          const mergedEvidence = Array.from(new Set([...existing.evidenceUrls, ...evidenceUrls]));
          const detailsChanged = details !== null && details !== existing.details;
          const evidenceChanged = !arraysEqual(existing.evidenceUrls, mergedEvidence);
          const hasUpdate = detailsChanged || evidenceChanged;

          if (hasUpdate) {
            if (detailsChanged) existing.details = details;
            if (evidenceChanged) existing.evidenceUrls = mergedEvidence;
            existing.updatedAt = nowIso;
          }

          this.appendHistory(existing.id, {
            id: randomUUID(),
            reportId: existing.id,
            action: hasUpdate ? "updated" : "duplicate_retry",
            actor: reporterId,
            timestamp: nowIso,
            details,
            evidenceUrls: Object.freeze([...evidenceUrls]),
          });

          return {
            report: this.cloneReport(existing),
            created: false,
            deduplicated: true,
            updated: hasUpdate,
            alertEmitted: false,
          };
        }
      }

      const report: InvoiceFraudReport = {
        id: randomUUID(),
        identityKey,
        reporterId,
        invoiceId,
        issuerId: input.issuerId?.trim() || null,
        rawReason,
        normalizedReason,
        details,
        evidenceUrls,
        status: "active",
        duplicateAttempts: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      this.reportsById.set(report.id, report);
      this.activeByIdentity.set(identityKey, report.id);
      this.appendHistory(report.id, {
        id: randomUUID(),
        reportId: report.id,
        action: "created",
        actor: reporterId,
        timestamp: nowIso,
        details,
        evidenceUrls: Object.freeze([...evidenceUrls]),
      });

      let alertEmitted = false;
      if (this.onAlert) {
        await this.onAlert({
          reportId: report.id,
          invoiceId: report.invoiceId,
          issuerId: report.issuerId,
          reporterId: report.reporterId,
          normalizedReason: report.normalizedReason,
          createdAt: nowIso,
        });
        alertEmitted = true;
      }

      return {
        report: this.cloneReport(report),
        created: true,
        deduplicated: false,
        updated: false,
        alertEmitted,
      };
    });
  }

  async updateStatus(
    reportId: string,
    status: FraudReportStatus,
    actor: string,
    note?: string | null
  ): Promise<InvoiceFraudReport> {
    const report = this.reportsById.get(reportId);
    if (!report) {
      throw new ServiceError("FRAUD_REPORT_NOT_FOUND", "Fraud report not found.", 404);
    }

    const nowIso = this.now().toISOString();
    report.status = status;
    report.updatedAt = nowIso;

    if (status !== "active" && this.activeByIdentity.get(report.identityKey) === report.id) {
      this.activeByIdentity.delete(report.identityKey);
    }

    this.appendHistory(report.id, {
      id: randomUUID(),
      reportId: report.id,
      action: "status_changed",
      actor,
      timestamp: nowIso,
      details: note?.trim() || `status -> ${status}`,
      evidenceUrls: Object.freeze([]),
    });

    return this.cloneReport(report);
  }

  getHistory(reportId: string): ReadonlyArray<FraudReportHistoryEntry> {
    const entries = this.historyByReportId.get(reportId) ?? [];
    return entries.map((e) => ({ ...e, evidenceUrls: [...e.evidenceUrls] }));
  }

  getAdminSummary(filters?: {
    invoiceId?: string;
    status?: FraudReportStatus;
  }): FraudReportAdminSummary {
    const all = Array.from(this.reportsById.values()).filter((r) => {
      if (filters?.invoiceId && r.invoiceId !== filters.invoiceId) return false;
      if (filters?.status && r.status !== filters.status) return false;
      return true;
    });

    const reporters = new Set<string>();
    const byReason: Record<string, number> = {};
    const byInvoiceMap = new Map<
      string,
      {
        activeCount: number;
        totalCount: number;
        duplicateSuppressedCount: number;
        reporters: Set<string>;
        reasons: Set<string>;
      }
    >();

    let totalActiveReports = 0;
    let totalDuplicateSuppressed = 0;

    for (const report of all) {
      reporters.add(report.reporterId);
      if (report.status === "active") {
        totalActiveReports += 1;
        byReason[report.normalizedReason] = (byReason[report.normalizedReason] ?? 0) + 1;
      }
      totalDuplicateSuppressed += report.duplicateAttempts;

      const bucket = byInvoiceMap.get(report.invoiceId) ?? {
        activeCount: 0,
        totalCount: 0,
        duplicateSuppressedCount: 0,
        reporters: new Set<string>(),
        reasons: new Set<string>(),
      };
      bucket.totalCount += 1;
      if (report.status === "active") bucket.activeCount += 1;
      bucket.duplicateSuppressedCount += report.duplicateAttempts;
      bucket.reporters.add(report.reporterId);
      bucket.reasons.add(report.normalizedReason);
      byInvoiceMap.set(report.invoiceId, bucket);
    }

    const byInvoice: InvoiceFraudAggregate[] = Array.from(byInvoiceMap.entries()).map(
      ([invoiceId, b]) => ({
        invoiceId,
        activeCount: b.activeCount,
        totalCount: b.totalCount,
        duplicateSuppressedCount: b.duplicateSuppressedCount,
        uniqueReporters: b.reporters.size,
        reasons: Array.from(b.reasons).sort(),
      })
    );

    return {
      reports: all.map((r) => this.cloneReport(r)),
      aggregates: {
        totalReports: all.length,
        totalActiveReports,
        totalDuplicateSuppressed,
        uniqueReporters: reporters.size,
        byInvoice,
        byReason,
      },
    };
  }

  private appendHistory(reportId: string, entry: FraudReportHistoryEntry): void {
    const existing = this.historyByReportId.get(reportId) ?? [];
    existing.push(Object.freeze(entry));
    this.historyByReportId.set(reportId, existing);
  }

  private cloneReport(r: InvoiceFraudReport): InvoiceFraudReport {
    return {
      ...r,
      evidenceUrls: [...r.evidenceUrls],
    };
  }

  private async withIdentityLock<T>(identityKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.inFlightLocks.get(identityKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.inFlightLocks.set(identityKey, chained);

    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.inFlightLocks.get(identityKey) === chained) {
        this.inFlightLocks.delete(identityKey);
      }
    }
  }
}
