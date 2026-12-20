import { Router, type NextFunction, type Request, type Response } from "express";
import type { InvestmentService } from "@/services/investment.service";
import { PublicAppError } from "@/utils/http-error";
import { ServiceError } from "@/utils/service-error";

export interface AdminInvestmentEligibilityRouterDeps {
  investmentService: InvestmentService;
}

/**
 * Authorized audit endpoint for inspecting privacy-minimized investor
 * eligibility evidence captured at investment creation time (#1018).
 */
export function createAdminInvestmentEligibilityRouter({
  investmentService,
}: AdminInvestmentEligibilityRouterDeps): Router {
  const router = Router();

  router.get(
    "/investments/:investmentId/eligibility-evidence",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const investmentId = String(req.params.investmentId ?? "").trim();
        const auditRecord = await investmentService.getInvestmentEligibilityAudit(investmentId);
        res.status(200).json({ success: true, data: auditRecord });
      } catch (error) {
        if (error instanceof ServiceError) {
          next(new PublicAppError(error.statusCode, error.message, error.code, error.details));
          return;
        }
        next(error);
      }
    }
  );

  return router;
}
