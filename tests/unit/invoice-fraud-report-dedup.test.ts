import express from "express";
import request from "supertest";
import {
  InvoiceFraudReportService,
  normalizeFraudReason,
  type FraudReportAlert,
} from "../../src/services/invoice-fraud-report.service";
import { createAdminFraudReportsRouter } from "../../src/routes/admin/fraud-reports.routes";

describe("Invoice fraud report deduplication (#890)", () => {
  it("normalizes reasons consistently and prevents duplicate active reports and duplicate alerts", async () => {
    expect(normalizeFraudReason("  Duplicate   Invoice!! ")).toBe("duplicate invoice");
    expect(normalizeFraudReason("duplicate invoice")).toBe("duplicate invoice");

    const alerts: FraudReportAlert[] = [];
    const service = new InvoiceFraudReportService({
      onAlert: (alert) => {
        alerts.push(alert);
      },
    });

    const first = await service.submitReport({
      reporterId: "investor-1",
      invoiceId: "inv-100",
      issuerId: "issuer-1",
      reason: "  Forged   Signature!! ",
      details: "Signature mismatch on page 2",
      evidenceUrls: ["https://example.com/e1.pdf"],
    });

    expect(first.created).toBe(true);
    expect(first.deduplicated).toBe(false);
    expect(first.alertEmitted).toBe(true);
    expect(alerts).toHaveLength(1);

    // Exact retry with different casing/punctuation -> deduplicated, NO duplicate alert
    const retry = await service.submitReport({
      reporterId: "investor-1",
      invoiceId: "inv-100",
      issuerId: "issuer-1",
      reason: "forged signature",
      details: "Signature mismatch on page 2",
      evidenceUrls: ["https://example.com/e1.pdf"],
    });

    expect(retry.created).toBe(false);
    expect(retry.deduplicated).toBe(true);
    expect(retry.updated).toBe(false);
    expect(retry.alertEmitted).toBe(false);
    expect(retry.report.id).toBe(first.report.id);
    expect(retry.report.duplicateAttempts).toBe(1);
    expect(alerts).toHaveLength(1);

    // Duplicate with new evidence/details -> updates existing record, appends history, still NO duplicate alert
    const updated = await service.submitReport({
      reporterId: "investor-1",
      invoiceId: "inv-100",
      reason: "FORGED SIGNATURE",
      details: "Added bank statement confirming mismatch",
      evidenceUrls: ["https://example.com/e2.pdf"],
    });

    expect(updated.created).toBe(false);
    expect(updated.deduplicated).toBe(true);
    expect(updated.updated).toBe(true);
    expect(updated.alertEmitted).toBe(false);
    expect(updated.report.id).toBe(first.report.id);
    expect(updated.report.details).toBe("Added bank statement confirming mismatch");
    expect(updated.report.evidenceUrls).toEqual([
      "https://example.com/e1.pdf",
      "https://example.com/e2.pdf",
    ]);
    expect(alerts).toHaveLength(1);

    // Append-only history preserves created, duplicate_retry, and updated events
    const history = service.getHistory(first.report.id);
    expect(history.map((h) => h.action)).toEqual(["created", "duplicate_retry", "updated"]);
  });

  it("keeps distinct reasons and distinct reporters visible as separate active reports", async () => {
    const alerts: FraudReportAlert[] = [];
    const service = new InvoiceFraudReportService({
      onAlert: (alert) => {
        alerts.push(alert);
      },
    });

    const r1 = await service.submitReport({
      reporterId: "investor-1",
      invoiceId: "inv-200",
      reason: "Duplicate invoice",
    });
    const r2 = await service.submitReport({
      reporterId: "investor-1",
      invoiceId: "inv-200",
      reason: "Inflated amount",
    });
    const r3 = await service.submitReport({
      reporterId: "investor-2",
      invoiceId: "inv-200",
      reason: "Duplicate invoice",
    });

    expect(new Set([r1.report.id, r2.report.id, r3.report.id]).size).toBe(3);
    expect(alerts).toHaveLength(3);

    const summary = service.getAdminSummary({ invoiceId: "inv-200" });
    expect(summary.reports).toHaveLength(3);
    expect(summary.aggregates.totalActiveReports).toBe(3);
    expect(summary.aggregates.uniqueReporters).toBe(2);
    expect(summary.aggregates.byReason).toEqual({
      "duplicate invoice": 2,
      "inflated amount": 1,
    });
  });

  it("serializes concurrent identical submissions so exactly one record wins and one alert fires", async () => {
    let alertCount = 0;
    const service = new InvoiceFraudReportService({
      onAlert: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        alertCount += 1;
      },
    });

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        service.submitReport({
          reporterId: "investor-race",
          invoiceId: "inv-race",
          reason: "Fictitious buyer",
        })
      )
    );

    const winners = results.filter((r) => r.created);
    const deduped = results.filter((r) => r.deduplicated);

    expect(winners).toHaveLength(1);
    expect(deduped).toHaveLength(9);
    expect(alertCount).toBe(1);
    expect(new Set(results.map((r) => r.report.id)).size).toBe(1);

    const summary = service.getAdminSummary({ invoiceId: "inv-race" });
    expect(summary.aggregates.totalActiveReports).toBe(1);
    expect(summary.aggregates.totalDuplicateSuppressed).toBe(9);
  });

  it("exposes aggregate counts and append-only history through admin routes", async () => {
    const service = new InvoiceFraudReportService();

    const r1 = await service.submitReport({
      reporterId: "rep-1",
      invoiceId: "inv-a",
      reason: "Fake debtor",
    });
    await service.submitReport({
      reporterId: "rep-1",
      invoiceId: "inv-a",
      reason: "fake debtor!",
    });
    await service.submitReport({
      reporterId: "rep-2",
      invoiceId: "inv-a",
      reason: "Fake debtor",
    });
    await service.submitReport({
      reporterId: "rep-3",
      invoiceId: "inv-b",
      reason: "Double financing",
    });

    const app = express();
    app.use("/admin/fraud-reports", createAdminFraudReportsRouter(service));

    const res = await request(app).get("/admin/fraud-reports");
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.aggregates.totalActiveReports).toBe(3);
    expect(res.body.data.aggregates.totalDuplicateSuppressed).toBe(1);
    expect(res.body.data.aggregates.uniqueReporters).toBe(3);

    const invA = res.body.data.aggregates.byInvoice.find(
      (i: { invoiceId: string }) => i.invoiceId === "inv-a"
    );
    expect(invA).toEqual({
      invoiceId: "inv-a",
      activeCount: 2,
      totalCount: 2,
      duplicateSuppressedCount: 1,
      uniqueReporters: 2,
      reasons: ["fake debtor"],
    });

    const histRes = await request(app).get(`/admin/fraud-reports/${r1.report.id}/history`);
    expect(histRes.status).toBe(200);
    expect(histRes.body.data.history.map((h: { action: string }) => h.action)).toEqual([
      "created",
      "duplicate_retry",
    ]);
  });
});
