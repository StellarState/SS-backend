import { Router, type Request } from "express";

import { createAuthMiddleware } from "@/middleware/auth.middleware";
import type { AuthService } from "@/services/auth.service";
import type { DividendCycleFreezeService } from "@/services/dividend-cycle-freeze.service";
import type { IssuerSuspensionAppealService } from "@/services/issuer-suspension-appeal.service";
import type { PayoutAddressService } from "@/services/payout-address.service";
import { payoutAddressHistory } from "@/services/payout-address.service";
import { requireReason } from "@/services/dividend-cycle-freeze.service";
import type { AuthenticatedRequest } from "@/types/auth";
import type { DataSource } from "typeorm";
import { requireAdmin } from "./users.routes";

export interface AdminGovernanceDependencies {
  dataSource: DataSource;
  authService: AuthService;
  freezeService: DividendCycleFreezeService;
  appealService: IssuerSuspensionAppealService;
  payoutAddressService: PayoutAddressService;
}

const adminOf = (req: Request) => (req as AuthenticatedRequest).user!;
const reasonOf = (req: Request) => (req.body as { reason?: unknown } | undefined)?.reason;

/** Issues #891, #894, #898 — admin governance endpoints. Admin role required. */
export function createAdminGovernanceRouter({
  dataSource,
  authService,
  freezeService,
  appealService,
  payoutAddressService,
}: AdminGovernanceDependencies): Router {
  const router = Router();
  router.use(createAuthMiddleware(authService), requireAdmin);

  // ---- #898 dividend cycle freeze / thaw ----
  router.get("/dividend-cycles/:contractId/:cycleId/freeze", async (req, res) => {
    const { contractId, cycleId } = req.params;
    res.json({ success: true, data: await freezeService.getState(contractId, cycleId) });
  });
  router.post("/dividend-cycles/:contractId/:cycleId/freeze", async (req, res) => {
    const { contractId, cycleId } = req.params;
    const data = await freezeService.freeze(adminOf(req), contractId, cycleId, reasonOf(req));
    res.status(201).json({ success: true, data });
  });
  router.post("/dividend-cycles/:contractId/:cycleId/thaw", async (req, res) => {
    const { contractId, cycleId } = req.params;
    const data = await freezeService.thaw(adminOf(req), contractId, cycleId, reasonOf(req));
    res.status(201).json({ success: true, data });
  });

  // ---- #891 suspension appeals ----
  router.get("/suspension-appeals", async (req, res) => {
    res.json({ success: true, data: await appealService.list(req.query.status) });
  });
  router.get("/suspension-appeals/users/:userId", async (req, res) => {
    res.json({ success: true, data: await appealService.history(req.params.userId) });
  });
  router.post("/suspension-appeals/:id/review", async (req, res) => {
    res.json({ success: true, data: await appealService.startReview(adminOf(req), req.params.id) });
  });
  router.post("/suspension-appeals/:id/decision", async (req, res) => {
    const decision = (req.body as { decision?: unknown } | undefined)?.decision;
    const data = await appealService.decide(adminOf(req), req.params.id, decision, reasonOf(req));
    res.json({ success: true, data });
  });

  // ---- #894 payout address allowlist ----
  router.get("/payout-addresses/:wallet", async (req, res) => {
    res.json({ success: true, data: await payoutAddressService.list(req.params.wallet) });
  });
  router.get("/payout-addresses/users/:userId/history", async (req, res) => {
    res.json({ success: true, data: await payoutAddressHistory(dataSource, req.params.userId) });
  });
  router.post("/payout-addresses/:id/approve", async (req, res) => {
    res.json({
      success: true,
      data: await payoutAddressService.approve(adminOf(req), req.params.id),
    });
  });
  router.post("/payout-addresses/:id/revoke", async (req, res) => {
    const data = await payoutAddressService.revoke(
      adminOf(req),
      req.params.id,
      requireReason(reasonOf(req))
    );
    res.json({ success: true, data });
  });

  return router;
}
