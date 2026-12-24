import type { NextFunction, Request, Response } from "express";
import type { AuditService } from "../services/audit.service";
import type { AuthenticatedRequest } from "../types/auth";

/** Records successful controller actions after the action has completed. */
export function Audited(action: string): MethodDecorator {
  return (_target, _propertyKey, descriptor: PropertyDescriptor) => {
    const original = descriptor.value as (...args: unknown[]) => unknown;
    descriptor.value = async function (this: { auditService?: AuditService }, ...args: unknown[]) {
      const req = args[0] as Request;
      const res = args[1] as Response;
      const next = args[2] as NextFunction | undefined;
      let responseBody: unknown;
      let jsonCalled = false;
      const sendJson = res.json.bind(res);
      res.json = ((body: unknown) => {
        jsonCalled = true;
        responseBody = body;
        return res;
      }) as Response["json"];

      const result = await original.apply(this, args);
      if (jsonCalled && res.statusCode >= 200 && res.statusCode < 300 && this.auditService) {
        const user = (req as AuthenticatedRequest).user;
        const reviewerHeader = req.headers["x-reviewer-id"];
        const actor =
          user?.id ??
          user?.stellarAddress ??
          (reviewerHeader
            ? Array.isArray(reviewerHeader)
              ? reviewerHeader[0]
              : reviewerHeader
            : undefined) ??
          (req.headers["x-admin-key"] ? "admin-key" : "admin");
        try {
          await this.auditService.record({
            actor: String(actor),
            action,
            resource: req.originalUrl.split("?")[0],
            before: (req as Request & { auditBefore?: unknown }).auditBefore ?? null,
            after: responseBody,
          });
          res.json = sendJson;
          sendJson(responseBody);
        } catch (error) {
          res.json = sendJson;
          if (next && !res.headersSent) next(error);
          else if (!res.headersSent) {
            res.status(500);
            sendJson({ success: false, error: { code: "AUDIT_WRITE_FAILED" } });
          }
        }
      } else if (jsonCalled && !res.headersSent) {
        res.json = sendJson;
        sendJson(responseBody);
      }
      return result;
    };
    return descriptor;
  };
}
