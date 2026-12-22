import express, { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { KycService } from "../services/kyc.service";
import { createKycController } from "../controllers/kyc.controller";
import { createAuthMiddleware, requireSeller } from "../middleware/auth.middleware";
import { HttpError } from "../utils/http-error";
import type { AuthService } from "../services/auth.service";
import { UserType } from "../types/enums";
import type { AuthenticatedRequest } from "../types/auth";

const KYC_DOCUMENT_TYPES = [
  "passport",
  "national_id",
  "drivers_license",
  "business",
  "identity",
  "address",
] as const;

const submitKycSchema = z.object({
  documentType: z.enum(KYC_DOCUMENT_TYPES, {
    message:
      "documentType must be one of: passport, national_id, drivers_license, business, identity, address",
  }),
  documentNumber: z.string().trim().min(1, "documentNumber is required").max(255),
  ipfsDocumentUrl: z.string().trim().url("ipfsDocumentUrl must be a valid URL"),
});

const submitKycFlexibleSchema = z
  .object({
    sellerDetails: z.record(z.string(), z.unknown()).optional(),
    businessName: z.string().trim().max(255).optional(),
    companyName: z.string().trim().max(255).optional(),
    businessRegistrationNumber: z.string().trim().max(255).optional(),
    registrationNumber: z.string().trim().max(255).optional(),
    taxId: z.string().trim().max(255).optional(),
    contactEmail: z.string().email().optional(),
    contactPhone: z.string().trim().max(50).optional(),
    address: z.string().trim().max(500).optional(),
    documentCids: z
      .union([
        z.array(z.string().trim().min(1)).min(1),
        z.record(z.string(), z.string().trim().min(1)),
      ])
      .optional(),
    documentCid: z.string().trim().optional(),
    cids: z.array(z.string().trim().min(1)).optional(),
    ipfsCids: z.array(z.string().trim().min(1)).optional(),
    ipfsDocumentUrl: z.string().trim().optional(),
    documents: z
      .union([z.record(z.string(), z.unknown()), z.array(z.string().trim().min(1))])
      .optional(),
    documentType: z.enum(KYC_DOCUMENT_TYPES).optional(),
    documentNumber: z.string().trim().max(255).optional(),
    verificationType: z.string().optional(),
    providerReference: z.string().optional(),
  })
  .passthrough()
  .refine(
    (v) =>
      Boolean(
        v.documentCids ||
        v.documentCid ||
        v.cids ||
        v.ipfsCids ||
        v.ipfsDocumentUrl ||
        v.documents ||
        v.documentNumber ||
        v.providerReference
      ),
    { message: "At least one IPFS document CID or URL is required for KYC submission." }
  );

function validateKycBody(req: Request, _res: Response, next: NextFunction): void {
  const parsed = submitKycSchema.safeParse(req.body);
  if (!parsed.success) {
    next(
      new HttpError(
        422,
        "Invalid KYC submission.",
        parsed.error.issues.map((i) => i.message)
      )
    );
    return;
  }

  req.body = parsed.data;
  next();
}

function validateSubmitKycBody(req: Request, _res: Response, next: NextFunction): void {
  const parsed = submitKycFlexibleSchema.safeParse(req.body);
  if (!parsed.success) {
    next(
      new HttpError(
        422,
        "Invalid KYC submission.",
        parsed.error.issues.map((i) => i.message)
      )
    );
    return;
  }

  req.body = parsed.data;
  next();
}

function createAdminAuthMiddleware(authService?: AuthService) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const adminKey = req.headers["x-admin-key"];
    if (adminKey && adminKey === process.env.ADMIN_API_KEY) {
      return next();
    }

    if (!authService) {
      return next(new HttpError(401, "Admin authentication required."));
    }

    const auth = createAuthMiddleware(authService);
    auth(req as AuthenticatedRequest, res, (err?: unknown) => {
      if (err) return next(err);
      const user = (req as AuthenticatedRequest).user;
      const userRecord = user as unknown as Record<string, unknown> | undefined;
      if (
        user &&
        (user.userType === UserType.ADMIN ||
          userRecord?.isAdmin === true ||
          userRecord?.role === "admin")
      ) {
        return next();
      }
      return next(new HttpError(403, "Admin privileges required"));
    });
  };
}

export function createKycWebhookRouter(service: KycService): Router {
  const router = Router();
  const controller = createKycController(service);
  router.post(
    "/webhook",
    express.raw({ type: "application/json", limit: "256kb" }),
    controller.webhook
  );
  return router;
}

export function createKycRouter(service: KycService, authService: AuthService): Router {
  const router = Router();
  const controller = createKycController(service);
  const adminAuth = createAdminAuthMiddleware(authService);

  // POST /kyc - legacy route for seller identity documents
  router.post(
    "/",
    createAuthMiddleware(authService),
    requireSeller(),
    validateKycBody,
    controller.submitDocument
  );

  // POST /kyc/submit - accepts seller details and IPFS document CIDs
  router.post(
    "/submit",
    createAuthMiddleware(authService),
    validateSubmitKycBody,
    controller.submit
  );

  // GET /kyc/status - returns current verification status for authenticated wallet
  router.get("/status", createAuthMiddleware(authService), controller.getStatus);

  // GET /kyc - alias for /status
  router.get("/", createAuthMiddleware(authService), controller.getStatus);

  // Admin PATCH /kyc/:id/review - updates status to approved or rejected with reason
  router.patch("/:id/review", adminAuth, controller.review);

  router.patch("/review/:id", adminAuth, controller.review);

  // POST /kyc/resubmit - resubmission allowed on rejected status
  router.post(
    "/resubmit",
    createAuthMiddleware(authService),
    validateSubmitKycBody,
    controller.resubmit
  );

  // GET /kyc/history - history records
  router.get("/history", createAuthMiddleware(authService), controller.getHistory);

  return router;
}
