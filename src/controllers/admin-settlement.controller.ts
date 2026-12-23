import { Response } from "express";
import { AdminSettlementService } from "../services/admin-settlement.service";
import { AuthenticatedRequest } from "../types/auth";
import { ServiceError } from "../utils/service-error";
import type { AuditService } from "../services/audit.service";
import { Audited } from "../utils/audited.decorator";

const POSITIVE_DECIMAL_PATTERN = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

function normalizeRepaymentAmount(raw: unknown): string | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const str = String(raw);
    return POSITIVE_DECIMAL_PATTERN.test(str) ? str : null;
  }

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || !POSITIVE_DECIMAL_PATTERN.test(trimmed)) return null;
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    return trimmed;
  }

  return null;
}

function resolveHttpStatus(err: unknown): number {
  if (!err || typeof err !== "object") return 500;
  const candidate =
    (err as { statusCode?: unknown }).statusCode ?? (err as { status?: unknown }).status;
  if (typeof candidate === "number" && candidate >= 400 && candidate <= 599) {
    return candidate;
  }
  return 500;
}

export class AdminSettlementController {
  constructor(
    private readonly adminSettlementService: AdminSettlementService,
    readonly auditService?: AuditService
  ) {}

  @Audited("settlement.manual")
  async settleInvoice(req: AuthenticatedRequest, res: Response) {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          error: {
            code: "UNAUTHORIZED",
            message: "Authentication required",
          },
        });
      }

      if (req.user.role !== "admin") {
        return res.status(403).json({
          success: false,
          error: {
            code: "FORBIDDEN",
            message: "Admin access required",
          },
        });
      }

      const invoiceId = typeof req.params.invoiceId === "string" ? req.params.invoiceId.trim() : "";
      if (!invoiceId) {
        return res.status(400).json({
          success: false,
          error: {
            code: "INVALID_INVOICE_ID",
            message: "invoiceId path parameter is required",
          },
        });
      }

      if (req.body?.repaymentAmount === undefined || req.body?.repaymentAmount === null) {
        return res.status(400).json({
          success: false,
          error: {
            code: "MISSING_FIELDS",
            message: "repaymentAmount is required",
          },
        });
      }

      const repaymentAmount = normalizeRepaymentAmount(req.body?.repaymentAmount);
      if (!repaymentAmount) {
        return res.status(400).json({
          success: false,
          error: {
            code: "INVALID_REPAYMENT_AMOUNT",
            message: "repaymentAmount must be a positive decimal amount",
          },
        });
      }

      (req as AuthenticatedRequest & { auditBefore?: unknown }).auditBefore = {
        status: "funded",
      };

      const result = await this.adminSettlementService.settleInvoice({
        invoiceId,
        repaymentAmount,
        actorWallet: req.user.stellarAddress,
      });

      return res.status(200).json({
        success: true,
        data: result,
      });
    } catch (err: unknown) {
      if (err instanceof ServiceError) {
        return res.status(err.statusCode).json({
          success: false,
          error: {
            code: err.code,
            message: err.message,
            details: err.details,
          },
        });
      }

      const statusCode = resolveHttpStatus(err);
      const isServerError = statusCode >= 500;
      const code =
        !isServerError &&
        err &&
        typeof err === "object" &&
        typeof (err as { code?: unknown }).code === "string"
          ? (err as { code: string }).code
          : "INTERNAL_ERROR";

      const message =
        !isServerError &&
        err &&
        typeof err === "object" &&
        typeof (err as { message?: unknown }).message === "string"
          ? (err as { message: string }).message
          : "Internal server error";

      return res.status(statusCode).json({
        success: false,
        error: {
          code,
          message,
        },
      });
    }
  };
}
