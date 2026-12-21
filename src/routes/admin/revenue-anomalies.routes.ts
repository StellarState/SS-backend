import { Router, type Request, type Response, type NextFunction } from "express";
import type {
  CreatorRevenueAnomalyService,
  CreatorRevenueType,
} from "@/services/creator-revenue-anomaly.service";
import { AppError } from "@/utils/http-error";

export function createAdminRevenueAnomaliesRouter(
  anomalyService: CreatorRevenueAnomalyService
): Router {
  const router = Router();

  router.get("/", (req: Request, res: Response, next: NextFunction) => {
    try {
      const creatorId =
        typeof req.query.creatorId === "string" && req.query.creatorId.trim()
          ? req.query.creatorId.trim()
          : undefined;
      const rawType =
        typeof req.query.revenueType === "string" && req.query.revenueType.trim()
          ? req.query.revenueType.trim()
          : undefined;

      if (rawType && rawType !== "royalty" && rawType !== "dividend") {
        throw new AppError(
          400,
          `Invalid revenueType '${rawType}'. Expected 'royalty' or 'dividend'.`,
          "INVALID_REVENUE_ANOMALY_FILTER"
        );
      }

      const data = anomalyService.getGroupedAnomalies({
        creatorId,
        revenueType: rawType as CreatorRevenueType | undefined,
      });

      res.status(200).json({ success: true, data });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
