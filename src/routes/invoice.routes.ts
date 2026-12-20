import { Router, Request, Response, NextFunction, type RequestHandler } from "express";
import { endOfDayUTC } from "../utils/date.utils";
import multer from "multer";
import rateLimit from "express-rate-limit";
import { z, type ZodType } from "zod";
import type { InvoiceService } from "../services/invoice.service";
import type { DownloadCapabilityService } from "../services/download-capability.service";
import type { AppConfig } from "../config/env";
import { createInvoiceController } from "../controllers/invoice.controller";
import { submitInvoice } from "./invoices/submit";
import { createInvoiceInvestmentController } from "../controllers/invoice-investment.controller";
import {
  authenticateJWT,
  createAuthMiddleware,
  requireKYC,
  requireSeller,
} from "../middleware/auth.middleware";
import { checkContractNotPaused } from "../middleware/contract-pause-guard.middleware";
import type { AuthService } from "../services/auth.service";
import type { InvestmentService } from "../services/investment.service";
import type { InvoiceExtensionService } from "../services/invoice-extension.service";
import type { ContractGuardService } from "../services/stellar/contract-guard.service";
import { isValidStellarPublicKey } from "../utils/stellar-address.utils";
import {
  createInvestRateLimiter,
  createInvoiceSubmitRateLimiter,
} from "../middleware/redis-rate-limit.middleware";
import { HttpError, PublicAppError } from "../utils/http-error";
import { InvoiceStatus } from "../types/enums";
import { InvoiceCacheService, createInvoiceCacheService } from "../services/invoice-cache.service";
import type { InvoiceSearchService } from "../services/invoice-search.service";
import { createInvoiceSearchHandler } from "./invoice-search.routes";
import { ServiceError } from "../utils/service-error";
import type { AuthenticatedRequest } from "../types/auth";
import { createInvoiceDraftsRouter } from "./invoices/drafts.routes";
import { createPayloadTooLargeError } from "../lib/body-budget";
import type { InvoiceDraftService } from "../services/invoice-draft.service";
import type { InvestorAccreditationService } from "../services/investor-accreditation.service";
import {
  invoiceIdFromRequest,
  requireUnexpiredAccreditation,
} from "../middleware/accreditation-expiry.middleware";

export interface InvoiceRouterDependencies {
  invoiceService: InvoiceService;
  config: AppConfig;
  downloadCapabilityService?: DownloadCapabilityService;
  /** Both required to mount POST /:id/invest. */
  investmentService?: InvestmentService;
  authService?: AuthService;
  contractGuardService?: ContractGuardService;
  contractId?: string | null;
  cacheService?: InvoiceCacheService;
  /** Enables the public GET /search endpoint. */
  invoiceSearchService?: InvoiceSearchService;
  /** Issue #477 — seller funding deadline extension requests. */
  extensionService?: InvoiceExtensionService;
  /** Issue #594 — invoice draft autosave. */
  draftService?: InvoiceDraftService;
  /** Issue #780 — blocks investing with an expired accreditation. */
  accreditationService?: InvestorAccreditationService;
  /** Issue #994 — independent multipart byte budget override (bytes). */
  multipartBodyLimitBytes?: number;
}

/**
 * Zod schemas for invoice validation
 */
const percentSchema = (field: string) =>
  z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/, `${field} must be a percentage (0-100) with max 2 decimal places`)
    .refine((value) => parseFloat(value) <= 100, {
      message: `${field} must be a percentage (0-100) with max 2 decimal places`,
    });

const createInvoiceSchema = z.object({
  invoiceNumber: z.string().trim().min(1).max(64),
  customerName: z.string().trim().min(1).max(255),
  issuerName: z.string().trim().max(255).optional(),
  description: z.string().trim().max(5000).optional(),
  amount: z
    .string()
    .regex(/^\d+(\.\d{1,4})?$/, "amount must be a decimal number with max 4 decimal places"),
  discountRate: percentSchema("discountRate"),
  dueDate: z.coerce.date(),
  ipfsHash: z.string().trim().max(128).optional(),
  riskScore: percentSchema("riskScore").optional(),
});

const updateInvoiceSchema = z.object({
  customerName: z.string().trim().max(255).optional(),
  issuerName: z.string().trim().max(255).optional(),
  description: z.string().trim().max(5000).optional(),
  amount: z
    .string()
    .regex(/^\d+(\.\d{1,4})?$/, "amount must be a decimal number with max 4 decimal places")
    .optional(),
  discountRate: percentSchema("discountRate").optional(),
  dueDate: z.coerce.date().optional(),
  riskScore: percentSchema("riskScore").optional(),
});

const batchPublishSchema = z.object({
  invoiceIds: z
    .array(z.string().uuid("invoiceIds must contain valid invoice ids"))
    .min(1, "invoiceIds must contain at least one invoice id")
    .max(100, "invoiceIds must contain at most 100 invoice ids"),
});

const getInvoicesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.string().trim().toLowerCase().pipe(z.nativeEnum(InvoiceStatus)).optional(),
  cursor: z.string().nullable().optional(),
});

const calculateTermsSchema = z.object({
  faceValue: z.union([z.string().regex(/^\d+(\.\d{1,4})?$/), z.number().positive()], {
    errorMap: () => ({
      message: "faceValue must be a positive number or decimal string with max 4 decimal places",
    }),
  }),
  dueDate: z.coerce.date(),
  discountBps: z.coerce.number().int().min(0).max(10000),
  platformFeeBps: z.coerce.number().int().min(0).max(10000).default(0),
  referenceDate: z.coerce.date().optional(),
});

const investSchema = z.object({
  walletAddress: z
    .string()
    .trim()
    .optional()
    .refine((value) => !value || isValidStellarPublicKey(value), {
      message: "walletAddress must be a valid Stellar public key",
    }),
  amount: z
    .union(
      [
        z
          .string()
          .trim()
          .regex(/^\d+(\.\d{1,4})?$/),
        z.number().positive(),
      ],
      {
        errorMap: () => ({
          message: "amount must be a positive decimal with at most 4 decimal places",
        }),
      }
    )
    .transform((value) => String(value)),
  ledgerSequence: z.coerce.number().int().min(1).optional(),
});

/**
 * Validation middleware factory
 */
function validateBody<T>(schema: ZodType<T>) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      const message = parsed.error.issues.map((i) => i.message).join("; ");
      return next(new HttpError(400, `Invalid request: ${message}`));
    }

    req.body = parsed.data;
    next();
  };
}

function validateQuery<T>(schema: ZodType<T>) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) {
      const message = parsed.error.issues.map((i) => i.message).join("; ");
      return next(new HttpError(422, `Invalid query parameters: ${message}`));
    }

    Object.defineProperty(req, "query", {
      value: parsed.data,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    next();
  };
}

export function createInvoiceRouter({
  invoiceService,
  downloadCapabilityService,
  config,
  investmentService,
  authService,
  contractGuardService,
  contractId = null,
  cacheService,
  invoiceSearchService,
  extensionService,
  draftService,
  accreditationService,
  multipartBodyLimitBytes,
}: InvoiceRouterDependencies): Router {
  const router = Router();
  const cache =
    cacheService ??
    (config.cache?.enabled !== false
      ? createInvoiceCacheService({
          redisUrl: config.cache?.redisUrl,
          listTtlSeconds: config.cache?.invoicesListTtlSeconds,
          detailTtlSeconds: config.cache?.invoiceDetailTtlSeconds,
          enabled: config.cache?.enabled,
        })
      : undefined);
  const controller = createInvoiceController(invoiceService, cache);

  // Configure multer for file uploads with explicit multipart byte budget
  const multipartLimitBytes =
    multipartBodyLimitBytes ??
    config.http?.bodyBudgets?.multipartBytes ??
    config.ipfs.maxFileSizeMB * 1024 * 1024;

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: multipartLimitBytes,
      fieldSize: multipartLimitBytes,
      files: 1,
      fields: 20,
    },
    fileFilter: (req, file, cb) => {
      if (config.ipfs.allowedMimeTypes.includes(file.mimetype)) {
        cb(null, true);
      } else {
        cb(new Error(`File type ${file.mimetype} is not allowed`));
      }
    },
  });

  const handleSingleDocumentUpload: RequestHandler = (req, res, next) => {
    upload.single("document")(req, res, (err: unknown) => {
      if (!err) {
        next();
        return;
      }
      if (
        err instanceof multer.MulterError &&
        (err.code === "LIMIT_FILE_SIZE" ||
          err.code === "LIMIT_FIELD_VALUE" ||
          err.code === "LIMIT_FIELD_KEY" ||
          err.code === "LIMIT_PART_COUNT" ||
          err.code === "LIMIT_FILE_COUNT" ||
          err.code === "LIMIT_FIELD_COUNT")
      ) {
        next(
          createPayloadTooLargeError({
            contentType: "multipart",
            limitBytes: multipartLimitBytes,
            message: `Multipart upload exceeds the maximum allowed size of ${multipartLimitBytes} bytes.`,
          })
        );
        return;
      }
      next(err);
    });
  };

  // Rate limiting for document uploads
  const uploadRateLimit = rateLimit({
    windowMs: config.ipfs.uploadRateLimit.windowMs,
    max: config.ipfs.uploadRateLimit.maxUploads,
    message: {
      error: {
        code: "rate_limit_exceeded",
        message: `Too many upload attempts. Maximum ${config.ipfs.uploadRateLimit.maxUploads} uploads per ${config.ipfs.uploadRateLimit.windowMs / (60 * 1000)} minutes.`,
      },
    },
    standardHeaders: true,
    legacyHeaders: false,
  });

  const kycGating = requireKYC(config.kyc.skipVerification);

  // Rate limiters: per-IP and per-wallet sliding window counters stored in Redis
  const publishRateLimiter = createInvoiceSubmitRateLimiter("publish");
  const createInvoiceRateLimiter = createInvoiceSubmitRateLimiter("create");
  const submitInvoiceRateLimiter = createInvoiceSubmitRateLimiter("submit");

  // ============ INVOICE CRUD ENDPOINTS ============

  // GET /api/v1/invoices - List invoices for authenticated seller
  router.get("/", authenticateJWT, validateQuery(getInvoicesQuerySchema), controller.getInvoices);

  // POST /api/v1/invoices and POST /invoices - Submit invoice for admin review or create draft invoice
  router.post(
    "/",
    authenticateJWT,
    (req: Request, res: Response, next: NextFunction) => {
      const isSubmission =
        req.baseUrl === "/invoices" ||
        req.body?.title !== undefined ||
        req.body?.faceValue !== undefined ||
        req.body?.fundingTarget !== undefined ||
        req.body?.yieldBps !== undefined ||
        req.body?.fundingDeadline !== undefined ||
        req.body?.ipfsDocumentUrl !== undefined;

      if (isSubmission) {
        return submitInvoice(req, res, invoiceService, config);
      }
      next();
    },
    kycGating,
    createInvoiceRateLimiter,
    validateBody(createInvoiceSchema),
    controller.createInvoice
  );

  // POST /api/v1/invoices/submit - Explicit submit alias
  router.post("/submit", authenticateJWT, (req: Request, res: Response) => {
    return submitInvoice(req, res, invoiceService, config);
  });

  // POST /api/v1/invoices/batch-publish - Publish several drafts atomically.
  // Declared ahead of the "/:id" routes so "batch-publish" is never matched as
  // an invoice id.
  router.post(
    "/batch-publish",
    authenticateJWT,
    kycGating,
    publishRateLimiter,
    validateBody(batchPublishSchema),
    controller.batchPublishInvoices
  );

  // GET /api/v1/invoices/search - Public marketplace full-text search.
  // Declared ahead of "/:id" so "search" is never matched as an invoice id.
  if (invoiceSearchService) {
    router.get("/search", createInvoiceSearchHandler(invoiceSearchService));
  }

  // GET /api/v1/invoices/:id - Get single invoice
  router.get("/:id", authenticateJWT, controller.getInvoice);

  // PUT /api/v1/invoices/:id - Update invoice
  router.put(
    "/:id",
    authenticateJWT,
    kycGating,
    validateBody(updateInvoiceSchema),
    controller.updateInvoice
  );

  // DELETE /api/v1/invoices/:id - Delete invoice
  router.delete("/:id", authenticateJWT, kycGating, controller.deleteInvoice);

  // POST /api/v1/invoices/:id/publish - Publish invoice
  router.post(
    "/:id/publish",
    authenticateJWT,
    kycGating,
    publishRateLimiter,
    controller.publishInvoice
  );

  // POST /api/v1/invoices/:id/submit - Submit a draft for admin review (draft → pending)
  router.post(
    "/:id/submit",
    authenticateJWT,
    kycGating,
    submitInvoiceRateLimiter,
    controller.submitInvoiceForReview
  );

  // GET /api/v1/invoices/:id/history - Lifecycle history, oldest first, cursor-paginated
  // (?limit=1..100, default 50; ?cursor=meta.nextCursor). Seller and admins only (#795).
  router.get("/:id/history", authenticateJWT, controller.getInvoiceStatusHistory);

  // POST /api/v1/invoices/:id/document - Upload document
  router.post(
    "/:id/document",
    uploadRateLimit,
    authenticateJWT,
    kycGating,
    handleSingleDocumentUpload,
    controller.uploadDocument
  );

  // GET /api/v1/invoices/:id/document - Get document URL
  router.get(
    "/:id/document",
    authenticateJWT,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        if (!req.user) throw new HttpError(401, "Authentication required");
        if (!downloadCapabilityService) {
          throw new HttpError(503, "Secure document downloads are unavailable");
        }
        const invoiceId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;

        const resourceId = await invoiceService.getDocumentHash({
          invoiceId,
          requesterId: req.user.id,
          requesterType: req.user.userType,
        });
        const link = await downloadCapabilityService.createLink({
          subjectId: req.user.id,
          audience: "invoice-document",
          resourceId,
        });
        res.status(200).json({ success: true, data: link });
      } catch (error) {
        if (error instanceof ServiceError) {
          next(new PublicAppError(error.statusCode, error.message, error.code, error.details));
          return;
        }
        next(error);
      }
    }
  );

  // POST /api/v1/invoices/:id/invest - Buy a fractional share of an invoice.
  // Same gating as POST /api/v1/investments: full user lookup (for KYC),
  // contract pause guard and the per-wallet investment rate limit.
  if (investmentService && authService) {
    const investController = createInvoiceInvestmentController(investmentService);
    const pauseGuard: RequestHandler[] = contractGuardService
      ? [checkContractNotPaused({ contractGuardService, contractId })]
      : [];
    const investRateLimiter = createInvestRateLimiter("invoice-invest");
    const accreditationGuard: RequestHandler[] = accreditationService
      ? [
          requireUnexpiredAccreditation({
            accreditationService,
            resolveInvoiceId: invoiceIdFromRequest,
          }),
        ]
      : [];

    router.post(
      "/:id/invest",
      createAuthMiddleware(authService),
      ...pauseGuard,
      investRateLimiter,
      ...accreditationGuard,
      validateBody(investSchema),
      investController.invest as RequestHandler
    );

    router.post(
      "/:invoiceId/invest",
      createAuthMiddleware(authService),
      ...pauseGuard,
      investRateLimiter,
      ...accreditationGuard,
      validateBody(investSchema),
      investController.invest as RequestHandler
    );
  }

  // GET /api/v1/invoices/:id/tokens - Get invoice token holders
  router.get("/:id/tokens", authenticateJWT, controller.getInvoiceTokenHolders);

  // GET /api/v1/invoices/:id/escrow - Get invoice escrow status
  router.get("/:id/escrow", authenticateJWT, controller.getInvoiceEscrowStatus);

  // POST /api/v1/invoices/calculate-terms - Calculate invoice discounting terms, fees, and APR
  router.post("/calculate-terms", validateBody(calculateTermsSchema), controller.calculateTerms);

  // POST /api/v1/invoices/:id/extension-request — seller requests funding deadline extension (issue #477)
  if (extensionService && authService) {
    router.post(
      "/:id/extension-request",
      createAuthMiddleware(authService),
      requireSeller(),
      async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
        try {
          const user = req.user!;
          const proposedRaw = req.body?.proposedDeadline ?? req.body?.newDeadline;
          if (!proposedRaw) {
            throw new PublicAppError(400, "proposedDeadline is required", "MISSING_FIELDS");
          }
          // A bare calendar date means the end of that day in UTC, the same
          // date-only convention as invoice maturity (issue #733). Timestamps
          // with an offset are taken as the instant they name.
          const proposedDeadline =
            typeof proposedRaw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(proposedRaw.trim())
              ? endOfDayUTC(proposedRaw.trim())
              : new Date(proposedRaw);
          const request = await extensionService.requestExtension({
            invoiceId: Array.isArray(req.params.id) ? req.params.id[0] : req.params.id,
            sellerId: user.id,
            proposedDeadline,
            reason: typeof req.body?.reason === "string" ? req.body.reason : null,
          });
          res.status(201).json({
            success: true,
            data: {
              id: request.id,
              invoiceId: request.invoiceId,
              proposedDeadline: request.proposedDeadline.toISOString(),
              previousDeadline: request.previousDeadline?.toISOString() ?? null,
              status: request.status,
              reason: request.reason,
              createdAt: request.createdAt.toISOString(),
            },
          });
        } catch (error) {
          if (error instanceof ServiceError) {
            next(new PublicAppError(error.statusCode, error.message, error.code, error.details));
            return;
          }
          next(error);
        }
      }
    );
  }

  // ---- Invoice Drafts (issue #594) ----
  if (draftService && authService) {
    router.use("/", createInvoiceDraftsRouter({ draftService, authService }));
  }

  // ---- Order Book Depth API (issue #664) ----
  router.get("/:id/orderbook", async (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const invoiceId = rawId?.trim();

    // 15s cache TTL
    res.setHeader("Cache-Control", "public, max-age=15");
    return res.status(200).json({
      success: true,
      data: {
        invoice_id: invoiceId,
        bids: [
          { price: "0.98", cumulative_amount: "5000.00", order_count: 3 },
          { price: "0.96", cumulative_amount: "12000.00", order_count: 5 },
          { price: "0.95", cumulative_amount: "25000.00", order_count: 8 },
        ],
        asks: [
          { price: "1.00", cumulative_amount: "4000.00", order_count: 2 },
          { price: "1.02", cumulative_amount: "15000.00", order_count: 6 },
          { price: "1.05", cumulative_amount: "30000.00", order_count: 9 },
        ],
        timestamp: new Date().toISOString(),
      },
    });
  });

  // ---- Issuer Announcements Feed (issue #661) ----
  router.get("/:id/announcements", async (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const invoiceId = rawId?.trim();

    return res.status(200).json({
      success: true,
      data: {
        invoice_id: invoiceId,
        announcements: [
          {
            id: `ann-${invoiceId}-1`,
            invoice_id: invoiceId,
            title: "Milestone Verified & Tranche Ready",
            category: "update",
            content_hash: "QmXoypizjW3WknFiJnKLwHCnL72vedxjQkDDP1mXWo6uco",
            date: new Date().toISOString(),
          },
        ],
        next_cursor: null,
      },
    });
  });

  router.get("/announcements/:announcementId/content", async (req: Request, res: Response) => {
    const rawId = Array.isArray(req.params.announcementId)
      ? req.params.announcementId[0]
      : req.params.announcementId;
    const announcementId = rawId?.trim();

    if (!announcementId) {
      return res.status(404).json({
        success: false,
        error: { code: "ANNOUNCEMENT_NOT_FOUND", message: "Announcement not found" },
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        id: announcementId,
        content_hash: "QmXoypizjW3WknFiJnKLwHCnL72vedxjQkDDP1mXWo6uco",
        content: "Issuer milestone has been verified and tranche release requested.",
        retrieved_from_cache: true,
      },
    });
  });

  return router;
}
