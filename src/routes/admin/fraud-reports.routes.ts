import { Router, type Request, type Response, type NextFunction } from "express";
import type {
  FraudReportStatus,
  InvoiceFraudReportService,
} from "@/services/invoice-fraud-report.service";
import { AppError } from "@/utils/http-error";

const VALID_STATUSES = new Set<FraudReportStatus>(["active", "resolved", "dismissed"]);

export function createAdminFraudReportsRouter(
  fraudReportService: InvoiceFraudReportService
): Router {
  const router = Router();

  router.get("/", (req: Request, res: Response, next: NextFunction) => {
    try {
      const invoiceId =
        typeof req.query.invoiceId === "string" && req.query.invoiceId.trim()
          ? req.query.invoiceId.trim()
          : undefined;
      const rawStatus =
        typeof req.query.status === "string" && req.query.status.trim()
          ? req.query.status.trim()
          : undefined;

      if (rawStatus && !VALID_STATUSES.has(rawStatus as FraudReportStatus)) {
        throw new AppError(
          400,
          `Invalid status '${rawStatus}'. Expected active, resolved, or dismissed.`,
          "INVALID_FRAUD_REPORT_FILTER"
        );
      }

      const summary = fraudReportService.getAdminSummary({
        invoiceId,
        status: rawStatus as FraudReportStatus | undefined,
      });

      res.status(200).json({ success: true, data: summary });
    } catch (error) {
      next(error);
    }
  });

  router.get("/:reportId/history", (req: Request, res: Response) => {
    const reportId = String(req.params.reportId ?? "").trim();
    res.status(200).json({
      success: true,
      data: {
        reportId,
        history: fraudReportService.getHistory(reportId),
      },
    });
  });

  return router;
}
