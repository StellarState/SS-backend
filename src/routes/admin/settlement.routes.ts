import { Router } from "express";
import { AdminSettlementController } from "../../controllers/admin-settlement.controller";
import type { AdminSettlementService } from "../../services/admin-settlement.service";
import { authenticateAdminJWT } from "../../middleware/admin-auth.middleware";
import type { AuditService } from "../../services/audit.service";

export interface AdminSettlementRouterDependencies {
  adminSettlementService: AdminSettlementService;
  auditService?: AuditService;
}

export function createAdminSettlementRouter({
  adminSettlementService,
  auditService,
}: AdminSettlementRouterDependencies): Router {
  const router = Router();
  const controller = new AdminSettlementController(adminSettlementService, auditService);

  // POST /api/v1/admin/invoices/:invoiceId/settle
  router.post(
    "/invoices/:invoiceId/settle",
    authenticateAdminJWT,
    controller.settleInvoice.bind(controller)
  );

  return router;
}
