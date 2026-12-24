import type { NextFunction, Request, Response } from "express";
import ipRangeCheck from "ip-range-check";

function normalizeIp(rawIp: string | undefined): string | null {
  if (!rawIp) {
    return null;
  }

  const trimmed = rawIp.trim();
  if (!trimmed) {
    return null;
  }

  // Normalize IPv4-mapped IPv6 addresses (e.g. ::ffff:192.0.2.1 -> 192.0.2.1)
  if (trimmed.toLowerCase().startsWith("::ffff:")) {
    return trimmed.slice(7);
  }

  return trimmed;
}

export function ipWhitelistMiddleware(allowedCidrs: string[]) {
  const normalizedCidrs = allowedCidrs.map((cidr) => cidr.trim()).filter((cidr) => cidr.length > 0);

  return (req: Request, res: Response, next: NextFunction): void => {
    if (normalizedCidrs.length === 0) {
      res.status(403).json({
        error: "Access denied: IP address not authorized.",
      });
      return;
    }

    const clientIp = normalizeIp(req.ip ?? req.socket?.remoteAddress);
    if (!clientIp) {
      res.status(403).json({
        error: "Access denied: IP address not authorized.",
      });
      return;
    }

    let isAllowed = false;
    try {
      isAllowed = ipRangeCheck(clientIp, normalizedCidrs);
    } catch {
      isAllowed = false;
    }

    if (!isAllowed) {
      res.status(403).json({
        error: "Access denied: IP address not authorized.",
      });
      return;
    }

    next();
  };
}

export function dynamicIpWhitelistMiddleware(
  getAllowedCidrs: () => Promise<string[]>,
  bypassPath: string
) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (req.path === bypassPath) {
      next();
      return;
    }

    const clientIp = normalizeIp(req.ip ?? req.socket?.remoteAddress);
    if (!clientIp) {
      res.status(403).json({ error: "Access denied: IP address not authorized." });
      return;
    }

    try {
      const allowedCidrs = (await getAllowedCidrs())
        .map((cidr) => cidr.trim())
        .filter((cidr) => cidr.length > 0);
      if (allowedCidrs.length > 0 && ipRangeCheck(clientIp, allowedCidrs)) {
        next();
        return;
      }
    } catch {
      // A failed allowlist lookup must deny access.
    }

    res.status(403).json({ error: "Access denied: IP address not authorized." });
  };
}
