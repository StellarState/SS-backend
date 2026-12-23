import { Router } from "express";
import { DataSource } from "typeorm";
import { Request, Response, NextFunction } from "express";

import {
  dynamicIpWhitelistMiddleware,
  ipWhitelistMiddleware,
} from "@/middleware/ip-whitelist.middleware";
import type { AdminIpAllowlistService } from "@/services/admin-ip-allowlist.service";
import { createAuthMiddleware, requireAdmin } from "@/middleware/auth.middleware";
import { User } from "@/models/User.model";
import { requireAdminRole } from "@/middleware/require-admin-role.middleware";
import type { AuthService } from "@/services/auth.service";
import type { AclService } from "@/services/acl.service";
import type { InvoiceService } from "@/services/invoice.service";
import type { InvestmentService } from "@/services/investment.service";
import { createAdminInvestmentEligibilityRouter } from "./investment-eligibility.routes";
import type { InvestorInsightsService } from "@/services/investor-insights.service";
import type { AdminUserService } from "@/services/admin-user.service";
import { createAdminUsersRouter } from "./users.routes";
import { createAdminGovernanceRouter } from "./governance.routes";
import { DividendCycleFreezeService } from "@/services/dividend-cycle-freeze.service";
import { IssuerSuspensionAppealService } from "@/services/issuer-suspension-appeal.service";
import { getPayoutAddressPolicy, PayoutAddressService } from "@/services/payout-address.service";
import type { InvoiceExtensionService } from "@/services/invoice-extension.service";
import type { AdminMetricsService, AdminMetricsQuery } from "@/services/admin-metrics.service";
import type { AdminSettlementService } from "@/services/admin-settlement.service";
import type { InvoiceEscrowContractService } from "@/services/stellar/invoice-escrow-contract.service";
import type { FeeScheduleService } from "@/services/fee-schedule.service";
import { approveKYC } from "./approve-kyc";
import { rejectKYC } from "./reject-kyc";
import { revokeKYC } from "./revoke-kyc";
import { KycService } from "@/services/kyc.service";
import { createKycController } from "@/controllers/kyc.controller";
import { approveInvoice } from "./approve-invoice";
import { rejectInvoice } from "./reject-invoice";
import { createAclController } from "./acl";
import { createRoyaltyAnalyticsService } from "@/services/royalty-analytics.service";
import { createAdminRoyaltiesRouter } from "./royalties.routes";
import { createAnalyticsSnapshotService } from "@/services/analytics-snapshot.service";
import { createAdminAnalyticsTrendsRouter } from "./analytics-trends.routes";
import { createAdminSettlementRouter } from "./settlement.routes";
import { createAdminFeesRouter } from "./fees.routes";
import { createWaitlistRouter } from "./waitlist.routes";
import { createAdminPoolRebalancesRouter } from "./pool-rebalances.routes";
import {
  createPoolRebalancePlanService,
  type PoolRebalanceExecutor,
} from "@/services/pool-rebalance-plan.service";
import {
  createPoolRebalanceIntentService,
  type PoolTransferExecutor,
} from "@/services/pool-rebalance-intent.service";
import { AppError, PublicAppError } from "@/utils/http-error";
import { ServiceError } from "@/utils/service-error";
import { logger } from "@/observability/logger";
import type { AuthenticatedRequest } from "@/types/auth";
import { listInvoices } from "./list-invoices";
import { reviewInvoice } from "./review-invoice";
import { createMaintenanceRouter } from "./maintenance.routes";
import type { MaintenanceModeService } from "@/services/maintenance-mode.service";
import type { WaitlistService } from "@/services/waitlist.service";
import type { NotificationDispatcher } from "@/lib/notification-dispatcher";
import { AuditService } from "@/services/audit.service";
import { createAuditLogsRouter } from "./audit-logs.routes";
import { createIndexerControlRouter } from "./indexer-control.routes";
import type { EventIndexerService } from "@/services/stellar/event-indexer.service";
import { createWorkerHealthRouter } from "./worker-health.routes";
import type { WorkerHealthRegistry } from "@/observability/worker-health";
import type { HorizonCursorHealthGuard } from "@/services/stellar/horizon-cursor-health.service";
import { createAdminFraudReportsRouter } from "./fraud-reports.routes";
import type { InvoiceFraudReportService } from "@/services/invoice-fraud-report.service";
import { createAdminRevenueAnomaliesRouter } from "./revenue-anomalies.routes";
import type { CreatorRevenueAnomalyService } from "@/services/creator-revenue-anomaly.service";

export interface AdminRouterDependencies {
  dataSource: DataSource;
  allowedCidrs: string[];
  ipAllowlistService?: AdminIpAllowlistService;
  authService: AuthService;
  aclService?: AclService;
  invoiceService?: InvoiceService;
  investmentService?: InvestmentService;
  investorInsightsService?: InvestorInsightsService;
  /** Optional: enables the /users management endpoints (admin JWT required). */
  adminUserService?: AdminUserService;
  extensionService?: InvoiceExtensionService;
  /** Issue #478 — platform metrics aggregation for the admin dashboard. */
  metricsService?: AdminMetricsService;
  /** Optional: enables POST /invoices/:invoiceId/settle for admin settlement. */
  adminSettlementService?: AdminSettlementService;
  adminWallets?: string[];
  kycService?: KycService;
  invoiceEscrowContractService?: InvoiceEscrowContractService;
  feeScheduleService?: FeeScheduleService;
  /** Optional: enables waitlist management endpoints (issue #599) */
  waitlistService?: WaitlistService;
  notificationService?: import("@/services/notification.service").NotificationService;
  notificationDispatcher?: NotificationDispatcher;
  auditService?: AuditService;
  maintenanceMode?: MaintenanceModeService;
  logger?: typeof logger;
  /** Optional: submits approved pool rebalances (issue #900). Without it, execute returns 503. */
  poolRebalanceExecutor?: PoolRebalanceExecutor;
  /** Optional: executes individual pool transfers for atomic intents (issue #901). */
  poolTransferExecutor?: PoolTransferExecutor;
  /** Optional: enables /indexer pause/resume controls (issue #1013). */
  eventIndexer?: EventIndexerService;
  /** Optional: enables /workers/health diagnostics (issue #1010). */
  workerHealthRegistry?: WorkerHealthRegistry;
  /** Optional: enables Horizon pagination cursor health diagnostics (issue #888). */
  horizonCursorHealth?: HorizonCursorHealthGuard;
  /** Optional: enables /fraud-reports deduplicated views & aggregates (issue #890). */
  fraudReportService?: InvoiceFraudReportService;
  /** Optional: enables /revenue-anomalies operator diagnostics (issue #899). */
  revenueAnomalyService?: CreatorRevenueAnomalyService;
}

interface ExtensionReviewBody {
  decision?: string;
  reviewNote?: string;
}

/**
 * Parses an optional ISO 8601 date boundary, rejecting garbage rather than
 * silently widening or emptying the reporting window.
 */
function parseDateBoundary(raw: unknown, field: string): Date | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const parsed = new Date(String(raw));
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError(400, `Invalid '${field}' date format. Use ISO 8601.`, "INVALID_DATE");
  }
  return parsed;
}

/**
 * Defers building a sub-router until it is actually requested.
 *
 * The analytics projections are only needed by their own endpoints, so
 * constructing them on the first request keeps the admin router mountable
 * without a live database connection.
 */
function lazyRouter(create: () => Router): Router {
  const router = Router();
  let delegate: Router | null = null;

  router.use((req: Request, res: Response, next: NextFunction) => {
    delegate ??= create();
    delegate(req, res, next);
  });

  return router;
}

export function createAdminRouter({
  dataSource,
  allowedCidrs,
  ipAllowlistService,
  invoiceService: _invoiceService,
  investorInsightsService,
  authService,
  aclService,
  invoiceService,
  investmentService,
  adminUserService,
  extensionService: _extensionService,
  metricsService: _metricsService,
  adminSettlementService,
  adminWallets = [],
  kycService,
  invoiceEscrowContractService,
  feeScheduleService,
  waitlistService: _waitlistService,
  notificationService: _notificationService,
  notificationDispatcher,
  auditService: providedAuditService,
  maintenanceMode,
  logger: appLogger = logger,
  poolRebalanceExecutor,
  poolTransferExecutor,
  eventIndexer,
  workerHealthRegistry,
  horizonCursorHealth,
  fraudReportService,
  revenueAnomalyService,
}: AdminRouterDependencies): Router {
  const router = Router();
  const auditService = providedAuditService ?? new AuditService(dataSource);

  // ---- Gate 1: IP whitelist (issue #478) ----
  // With no CIDRs configured the gate is open, so an unconfigured deployment
  // behaves like a normal router instead of rejecting every admin call.
  if (ipAllowlistService) {
    router.use(
      dynamicIpWhitelistMiddleware(
        async () => (await ipAllowlistService.getCurrent()).cidrs,
        "/ip-allowlist/rollback"
      )
    );
  } else if (allowedCidrs.length > 0) {
    router.use(ipWhitelistMiddleware(allowedCidrs));
  }

  // ---- Gate 2: admin role on the JWT (issue #543) ----
  // The analytics and metrics routers below have no handler-level credential
  // check of their own, so without this the IP whitelist would be the only
  // thing standing between a caller and the platform's numbers. A valid
  // `x-admin-key` still passes, which keeps the older KYC and invoice review
  // flows working exactly as they did before this gate existed.
  const requireAdminRoleMiddleware = requireAdminRole();
  router.use((req: Request, res: Response, next: NextFunction): void => {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey && adminKey === process.env.ADMIN_API_KEY) {
      next();
      return;
    }

    const authMiddleware = createAuthMiddleware(authService);
    authMiddleware(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }
      requireAdminRoleMiddleware(req, res, next);
    });
  });

  if (maintenanceMode) {
    router.use("/maintenance", createMaintenanceRouter(maintenanceMode, appLogger));
  }

  if (eventIndexer) {
    router.use("/indexer", createIndexerControlRouter(eventIndexer));
  }

  if (workerHealthRegistry) {
    router.use(
      "/workers/health",
      createWorkerHealthRouter(workerHealthRegistry, horizonCursorHealth)
    );
  }

  if (fraudReportService) {
    router.use("/fraud-reports", createAdminFraudReportsRouter(fraudReportService));
  }

  if (revenueAnomalyService) {
    router.use("/revenue-anomalies", createAdminRevenueAnomaliesRouter(revenueAnomalyService));
  }

  router.post("/approve-kyc", (req, res) => {
    approveKYC(req, res, dataSource, auditService);
  });

  router.post("/reject-kyc", (req, res) => {
    rejectKYC(req, res, dataSource, auditService);
  });

  router.post("/revoke-kyc", (req, res) => {
    revokeKYC(req, res, dataSource, auditService);
  });

  if (ipAllowlistService) {
    router.get("/ip-allowlist", async (_req, res, next) => {
      try {
        res.status(200).json({ success: true, data: await ipAllowlistService.getCurrent() });
      } catch (error) {
        next(error);
      }
    });

    router.get("/ip-allowlist/revisions", async (_req, res, next) => {
      try {
        res.status(200).json({ success: true, data: await ipAllowlistService.listRevisions() });
      } catch (error) {
        next(error);
      }
    });

    router.post("/ip-allowlist/preview", (req, res, next) => {
      try {
        const sourceIps =
          req.body?.sourceIps ?? [req.ip || req.socket.remoteAddress].filter(Boolean);
        const result = ipAllowlistService.preview(req.body?.cidrs, sourceIps);
        res.status(200).json({ success: true, data: result });
      } catch (error) {
        next(error);
      }
    });

    router.put("/ip-allowlist", async (req: AuthenticatedRequest, res, next) => {
      try {
        const actorId = req.user?.id ?? "admin-key";
        const revision = await ipAllowlistService.update(actorId, req.body?.cidrs);
        res.status(200).json({ success: true, data: revision });
      } catch (error) {
        next(error);
      }
    });

    router.post("/ip-allowlist/rollback", async (req: AuthenticatedRequest, res, next) => {
      try {
        const actorId = req.user?.id ?? "admin-key";
        const revisionId = req.body?.revisionId;
        if (revisionId !== undefined && typeof revisionId !== "string") {
          throw new AppError(
            400,
            "'revisionId' must be a string.",
            "INVALID_IP_ALLOWLIST_REVISION"
          );
        }
        const revision = await ipAllowlistService.rollback(actorId, revisionId);
        res.status(200).json({ success: true, data: revision });
      } catch (error) {
        next(error);
      }
    });
  }

  if (investorInsightsService) {
    router.get("/onboarding-bonus/pool-balance", async (_req, res, next) => {
      try {
        const balance = await investorInsightsService.getBonusPoolBalance();
        res.status(200).json({ success: true, data: { pool_balance: balance } });
      } catch (error) {
        next(error);
      }
    });
  }

  router.patch("/kyc/:id/review", (req, res, next) => {
    const service =
      kycService ??
      new KycService(
        dataSource,
        process.env.KYC_WEBHOOK_SECRET || "",
        undefined,
        undefined,
        auditService
      );
    const controller = createKycController(service);
    return controller.review(req, res, next);
  });

  if (notificationDispatcher) {
    router.get("/notification-dead-letters", async (req, res, next) => {
      try {
        const rawLimit = req.query.limit === undefined ? 100 : Number(req.query.limit);
        if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 500) {
          throw new AppError(400, "Limit must be between 1 and 500.", "INVALID_LIMIT");
        }
        res.status(200).json({
          success: true,
          data: await notificationDispatcher.listDeadLetters(rawLimit),
        });
      } catch (error) {
        next(error);
      }
    });

    router.post("/notification-dead-letters/:eventId/replay", async (req, res, next) => {
      try {
        const actorId = (req as AuthenticatedRequest).user?.id ?? "admin-key";
        const replayed = await notificationDispatcher.replayDeadLetter(
          String(req.params.eventId),
          actorId
        );
        if (!replayed) throw new AppError(404, "Dead letter not found.", "DEAD_LETTER_NOT_FOUND");
        res.status(202).json({ success: true, data: { eventId: req.params.eventId, replayed } });
      } catch (error) {
        next(error);
      }
    });

    router.delete("/notification-dead-letters/:eventId", async (req, res, next) => {
      try {
        const actorId = (req as AuthenticatedRequest).user?.id ?? "admin-key";
        const discarded = await notificationDispatcher.discardDeadLetter(
          String(req.params.eventId),
          actorId
        );
        if (!discarded) throw new AppError(404, "Dead letter not found.", "DEAD_LETTER_NOT_FOUND");
        res.status(200).json({ success: true, data: { eventId: req.params.eventId, discarded } });
      } catch (error) {
        next(error);
      }
    });
  }

  if (invoiceService) {
    // Legacy x-admin-key routes
    router.post("/invoices/:id/approve", (req, res) => {
      approveInvoice(req, res, invoiceService);
    });

    router.post("/invoices/:id/reject", (req, res) => {
      rejectInvoice(req, res, invoiceService);
    });

    // New JWT-authenticated admin routes for invoices
    if (authService) {
      const authenticateJWT = createAuthMiddleware(authService);
      const requireAdminJWT = requireAdmin(adminWallets);

      router.get("/invoices", authenticateJWT, requireAdminJWT, (req, res) => {
        listInvoices(req, res, invoiceService);
      });

      router.patch("/invoices/:invoiceId", authenticateJWT, requireAdminJWT, (req, res) => {
        reviewInvoice(req, res, invoiceService, invoiceEscrowContractService, async (sellerId) => {
          const seller = await dataSource.getRepository(User).findOne({ where: { id: sellerId } });
          return seller?.stellarAddress ?? "UNKNOWN";
        });
      });
    }
  }

  // ---- Admin user management (role assignment, suspension) ----
  if (adminUserService) {
    router.use("/users", createAdminUsersRouter(adminUserService, authService));
  }

  router.use("/audit-logs", createAuditLogsRouter(auditService));
  // ---- Governance: appeals (#891), payout addresses (#894), cycle freeze (#898) ----
  router.use(
    "/governance",
    createAdminGovernanceRouter({
      dataSource,
      authService,
      freezeService: new DividendCycleFreezeService(dataSource),
      appealService: new IssuerSuspensionAppealService(dataSource, _notificationService),
      payoutAddressService: new PayoutAddressService(dataSource, getPayoutAddressPolicy()),
    })
  );

  // ---- Integration ACL projected from ACLUpdated events ----
  if (aclService) {
    const acl = createAclController(aclService);
    router.get("/acl", acl.getAcl);
    router.get("/acl/log", acl.getAclLog);
  }

  // ---- Platform metrics (issue #478) ----
  if (_metricsService) {
    router.get("/metrics", async (req: Request, res: Response, next: NextFunction) => {
      try {
        const query: AdminMetricsQuery = {
          from: parseDateBoundary(req.query.from, "from"),
          to: parseDateBoundary(req.query.to, "to"),
        };
        const metrics = await _metricsService.getMetrics(query);
        res.status(200).json({ success: true, data: metrics });
      } catch (error) {
        next(error);
      }
    });
  }

  // ---- Invoice deadline extension review ----
  if (_extensionService) {
    router.post(
      "/invoices/:invoiceId/extensions/:requestId/review",
      async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
        try {
          const body = (req.body ?? {}) as ExtensionReviewBody;
          const decision = String(body.decision ?? "");
          if (decision !== "approve" && decision !== "reject") {
            next(
              new AppError(
                400,
                "'decision' must be either 'approve' or 'reject'.",
                "INVALID_EXTENSION_DECISION"
              )
            );
            return;
          }

          const reviewedBy = req.user?.stellarAddress ?? "admin";
          const result = await _extensionService.reviewExtension({
            invoiceId: String(req.params.invoiceId),
            requestId: String(req.params.requestId),
            decision,
            reviewedBy,
            reviewNote: body.reviewNote ? String(body.reviewNote) : null,
          });

          logger.info("Admin reviewed invoice deadline extension", {
            invoice_id: String(req.params.invoiceId),
            request_id: String(req.params.requestId),
            decision,
            reviewed_by: reviewedBy,
          });

          res.status(200).json({ success: true, data: result.request });
        } catch (error) {
          if (error instanceof ServiceError) {
            // Domain outcomes (not found, already reviewed, expired, beyond
            // maturity...) keep their status and code instead of becoming 500s.
            next(new PublicAppError(error.statusCode, error.message, error.code, error.details));
            return;
          }
          logger.error("Admin extension review failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          next(error);
        }
      }
    );
  }

  // ---- Royalty analytics (GET /admin/royalties/analytics) ----
  router.use(
    "/royalties",
    lazyRouter(() => {
      const royaltyAnalyticsService = createRoyaltyAnalyticsService(dataSource);
      return createAdminRoyaltiesRouter({ royaltyAnalyticsService });
    })
  );

  // ---- Analytics trends / daily snapshots (GET /admin/analytics/trends) ----
  router.use(
    "/analytics",
    lazyRouter(() => {
      const analyticsSnapshotService = createAnalyticsSnapshotService(dataSource);
      return createAdminAnalyticsTrendsRouter({ analyticsSnapshotService });
    })
  );

  // ---- Pool rebalance dry-run and snapshot-bound execution (issue #900) ----
  // Intent/compensation visibility added in issue #901.
  router.use(
    "/pools",
    lazyRouter(() => {
      const intentService = poolTransferExecutor
        ? createPoolRebalanceIntentService({
            dataSource,
            executor: poolTransferExecutor,
            logger: appLogger,
          })
        : undefined;
      return createAdminPoolRebalancesRouter(
        createPoolRebalancePlanService(dataSource, { executor: poolRebalanceExecutor }),
        intentService
      );
    })
  );

  if (adminSettlementService) {
    router.use("/", createAdminSettlementRouter({ adminSettlementService, auditService }));
  }

  // ---- Fee schedule management (issue #592) ----
  if (feeScheduleService) {
    router.use("/", createAdminFeesRouter(feeScheduleService, auditService));
  }

  // ---- Investment eligibility audit evidence (issue #1018) ----
  if (investmentService) {
    router.use("/", createAdminInvestmentEligibilityRouter({ investmentService }));
  }

  // ---- Waitlist management (issue #599) ----
  if (_waitlistService) {
    router.use(
      "/waitlist",
      createWaitlistRouter(_waitlistService, authService, _notificationService)
    );
  }

  return router;
}
