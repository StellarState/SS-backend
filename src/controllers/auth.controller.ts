import type { Response } from "express";
import type { AuthService } from "../services/auth.service";
import type { AuthenticatedRequest, AuthenticatedRequestUser } from "../types/auth";

function extractString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveClientIp(req: AuthenticatedRequest): string | undefined {
  if (req.ip) return req.ip;
  const forwarded = req.headers["x-forwarded-for"];
  if (Array.isArray(forwarded)) {
    return extractString(forwarded[0]?.split(",")[0]);
  }
  return extractString(forwarded?.split(",")[0]);
}

export function createAuthController(authService: AuthService) {
  return {
    // Request challenge for signing
    challenge: async (req: AuthenticatedRequest, res: Response): Promise<void> => {
      const target =
        extractString(req.body?.publicKey) ??
        extractString(req.body?.wallet) ??
        extractString(req.query?.publicKey) ??
        extractString(req.query?.wallet);

      if (!target) {
        res.status(400).json({
          success: false,
          error: {
            code: "MISSING_WALLET",
            message: "publicKey or wallet is required to request a challenge",
          },
        });
        return;
      }

      const challenge = await authService.createChallenge(target);
      const statusCode = req.method === "GET" ? 200 : 201;
      res.status(statusCode).json({
        ...challenge,
        challenge,
      });
    },

    // Verify signed challenge and create session
    verify: async (
      req: AuthenticatedRequest & {
        body: {
          publicKey?: string;
          wallet?: string;
          signature?: string;
          nonce?: string;
          challenge?: string;
        };
      },
      res: Response
    ): Promise<void> => {
      const publicKey =
        extractString(req.body?.publicKey) ?? extractString(req.body?.wallet);
      const signature = extractString(req.body?.signature);

      if (!publicKey || !signature) {
        res.status(400).json({
          success: false,
          error: {
            code: "INVALID_VERIFY_PAYLOAD",
            message: "publicKey (or wallet) and signature are required",
          },
        });
        return;
      }

      const ipAddress = resolveClientIp(req);
      const userAgent = extractString(req.headers["user-agent"]);

      const session = await authService.verifyChallenge({
        ...req.body,
        publicKey,
        wallet: publicKey,
        signature,
        ipAddress,
        userAgent,
      });

      res.status(200).json(session);
    },

    // Return current authenticated user
    me: async (req: AuthenticatedRequest, res: Response): Promise<void> => {
      const user: AuthenticatedRequestUser | undefined = req.user;
      if (!user) {
        res.status(401).json({
          success: false,
          error: {
            code: "UNAUTHORIZED",
            message: "Unauthorized",
          },
        });
        return;
      }

      res.status(200).json({ user });
    },
  };
}