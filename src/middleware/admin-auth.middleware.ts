import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";

import { HttpError } from "@/utils/http-error";
import { buildAuthFailureDetails, classifyJwtError } from "@/lib/auth-failure";
import type { AuthenticatedRequest } from "@/types/auth";
import { UserType, KYCStatus } from "@/types/enums";

interface AdminTokenPayload extends jwt.JwtPayload {
  sub: string;
  role: "admin";
}

const ALLOWED_ALGORITHMS: jwt.Algorithm[] = ["HS256"];

function getAdminJwtSecret(): string | undefined {
  const secret = process.env.ADMIN_JWT_SECRET ?? process.env.JWT_SECRET;
  const trimmed = secret?.trim();
  return trimmed ? trimmed : undefined;
}

function isAdminTokenPayload(decoded: unknown): decoded is AdminTokenPayload {
  if (typeof decoded !== "object" || decoded === null) {
    return false;
  }

  const candidate = decoded as Record<string, unknown>;
  return (
    typeof candidate.sub === "string" &&
    candidate.sub.trim().length > 0 &&
    candidate.role === "admin"
  );
}

export function authenticateAdminJWT(req: Request, _res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;

  if (!authHeader || !/^bearer\s+/i.test(authHeader)) {
    next(
      new HttpError(
        401,
        "Admin authorization token is required.",
        buildAuthFailureDetails(undefined, "missing_token")
      )
    );
    return;
  }

  const token = authHeader.slice(authHeader.search(/\s+/u)).trim();
  if (!token) {
    next(
      new HttpError(
        401,
        "Admin authorization token is required.",
        buildAuthFailureDetails(undefined, "missing_token")
      )
    );
    return;
  }

  const secret = getAdminJwtSecret();
  if (!secret) {
    next(new HttpError(500, "Admin authentication is not configured."));
    return;
  }

  let decoded: unknown;
  try {
    decoded = jwt.verify(token, secret, { algorithms: ALLOWED_ALGORITHMS });
  } catch (error) {
    next(
      new HttpError(
        401,
        "Invalid or expired admin token.",
        buildAuthFailureDetails(token, classifyJwtError(error))
      )
    );
    return;
  }

  if (!isAdminTokenPayload(decoded)) {
    next(
      new HttpError(
        403,
        "Admin role required.",
        buildAuthFailureDetails(token, "insufficient_role")
      )
    );
    return;
  }

  const issuedAt = new Date(
    typeof decoded.iat === "number" && Number.isFinite(decoded.iat)
      ? decoded.iat * 1000
      : Date.now()
  );

  (req as AuthenticatedRequest).user = {
    id: decoded.sub,
    stellarAddress: decoded.sub,
    email: null,
    role: "admin",
    userType: UserType.BOTH,
    kycStatus: KYCStatus.APPROVED,
    isKycVerified: true,
    createdAt: issuedAt,
    updatedAt: new Date(),
  };

  next();
}
