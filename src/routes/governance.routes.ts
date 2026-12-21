import { Router, type Request } from "express";

import { createAuthMiddleware } from "@/middleware/auth.middleware";
import type { AuthService } from "@/services/auth.service";
import type { IssuerSuspensionAppealService } from "@/services/issuer-suspension-appeal.service";
import type { PayoutAddressService } from "@/services/payout-address.service";
import type { AuthenticatedRequest } from "@/types/auth";

const userOf = (req: Request) => (req as AuthenticatedRequest).user!;

/**
 * Issue #891 — suspended issuers submit and track their appeal. Mounted ahead
 * of the suspended-wallet guard, and its auth lets suspended users through:
 * these are the only routes a suspended account can reach.
 */
export function createSuspensionAppealRouter(
  appeals: IssuerSuspensionAppealService,
  authService: AuthService
): Router {
  const router = Router();
  router.use(createAuthMiddleware(authService, { allowSuspended: true }));

  router.post("/", async (req, res) => {
    res.status(201).json({ success: true, data: await appeals.submit(userOf(req).id, req.body) });
  });

  router.get("/mine", async (req, res) => {
    res.json({ success: true, data: await appeals.history(userOf(req).id) });
  });

  return router;
}

/** Issue #894 — issuers and investors propose and view their payout addresses. */
export function createPayoutAddressRouter(
  payoutAddresses: PayoutAddressService,
  authService: AuthService
): Router {
  const router = Router();
  router.use(createAuthMiddleware(authService));

  router.post("/", async (req, res) => {
    const address = (req.body as { address?: unknown } | undefined)?.address;
    res.status(201).json({
      success: true,
      data: await payoutAddresses.request(userOf(req), address),
    });
  });

  router.get("/", async (req, res) => {
    res.json({ success: true, data: await payoutAddresses.list(userOf(req).stellarAddress) });
  });

  return router;
}
