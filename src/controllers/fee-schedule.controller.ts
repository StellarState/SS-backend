import { Request, Response, NextFunction } from "express";
import {
  FeeScheduleService,
  UpdateFeeScheduleInput,
} from "../services/fee-schedule.service";
import { AppError } from "../utils/http-error";
import { logger } from "../observability/logger";
import type { AuthenticatedRequest } from "../types/auth";
import type { AuditService } from "../services/audit.service";
import { Audited } from "../utils/audited.decorator";

const STRICT_INT_PATTERN = /^\d+$/;

function parseBoundedInt(
  raw: unknown,
  fallback: number,
  min: number,
  max: number | undefined,
  code: string,
  message: string
): number {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }

  if (typeof raw !== "string") {
    throw new AppError(400, message, code);
  }

  const trimmed = raw.trim();
  if (!STRICT_INT_PATTERN.test(trimmed)) {
    throw new AppError(400, message, code);
  }

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || (max !== undefined && parsed > max)) {
    throw new AppError(400, message, code);
  }

  return parsed;
}

function normalizeChangeReason(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new AppError(400, "changeReason must be a string", "INVALID_CHANGE_REASON");
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export class FeeScheduleController {
  constructor(
    private readonly feeScheduleService: FeeScheduleService,
    readonly auditService?: AuditService
  ) {}

  /**
   * GET /admin/fees - Returns current fee schedule with all rates.
   */
  async getCurrentFeeSchedule(
    _req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const schedule = await this.feeScheduleService.getCurrentFeeSchedule();
      res.status(200).json({
        success: true,
        data: schedule,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PUT /admin/fees - Updates fee rates, admin only, validates rate bounds.
   */
  @Audited("fee_schedule.updated")
  async updateFeeSchedule(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) {
        throw new AppError(401, "Authentication required", "UNAUTHORIZED");
      }

      if (req.user.role !== "admin") {
        throw new AppError(403, "Admin access required", "FORBIDDEN");
      }

      const actorWallet = req.user.stellarAddress?.trim();
      if (!actorWallet) {
        throw new AppError(403, "Admin wallet address is required", "MISSING_ACTOR_WALLET");
      }

      const body =
        req.body && typeof req.body === "object"
          ? (req.body as Record<string, unknown>)
          : {};

      const input: UpdateFeeScheduleInput = {
        investmentFeeBps: body.investmentFeeBps as UpdateFeeScheduleInput["investmentFeeBps"],
        settlementFeeBps: body.settlementFeeBps as UpdateFeeScheduleInput["settlementFeeBps"],
        platformFeeBps: body.platformFeeBps as UpdateFeeScheduleInput["platformFeeBps"],
        secondaryMarketFeeBps:
          body.secondaryMarketFeeBps as UpdateFeeScheduleInput["secondaryMarketFeeBps"],
        changeReason: normalizeChangeReason(body.changeReason),
      };

      (req as AuthenticatedRequest & { auditBefore?: unknown }).auditBefore =
        await this.feeScheduleService.getCurrentFeeSchedule();

      const updatedSchedule = await this.feeScheduleService.updateFeeSchedule(
        input,
        actorWallet,
        req.user.role
      );

      logger.info("admin.fee_schedule_updated", {
        actor: actorWallet,
        role: req.user.role,
        investmentFeeBps: input.investmentFeeBps,
        settlementFeeBps: input.settlementFeeBps,
        platformFeeBps: input.platformFeeBps,
        secondaryMarketFeeBps: input.secondaryMarketFeeBps,
        hasChangeReason: Boolean(input.changeReason),
      });

      res.status(200).json({
        success: true,
        data: updatedSchedule,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /admin/fees/history - Returns paginated change log with actor, old and new values, timestamp.
   */
  async getFeeScheduleHistory(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const limit = parseBoundedInt(
        req.query.limit,
        50,
        1,
        100,
        "INVALID_LIMIT",
        "Limit must be between 1 and 100"
      );

      const offset = parseBoundedInt(
        req.query.offset,
        0,
        0,
        undefined,
        "INVALID_OFFSET",
        "Offset must be a non-negative integer"
      );

      const result = await this.feeScheduleService.getFeeScheduleHistory({
        limit,
        offset,
      });

      res.status(200).json({
        success: true,
        data: result.history,
        meta: {
          total: result.total,
          limit,
          offset,
        },
      });
    } catch (error) {
      next(error);
    }
  }
}

export function createFeeScheduleController(
  feeScheduleService: FeeScheduleService,
  auditService?: AuditService
): FeeScheduleController {
  return new FeeScheduleController(feeScheduleService, auditService);
}
