import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import type { AppLogger } from "../observability/logger";

import { AppError, HttpError, PublicAppError } from "../utils/http-error";
import type { AuthFailureDetails } from "../lib/auth-failure";
import { classifyContentType, createPayloadTooLargeError } from "../lib/body-budget";

export function notFoundMiddleware(_req: Request, _res: Response, next: NextFunction) {
  next(new HttpError(404, "Route not found."));
}

function normalizePayloadLimitError(error: unknown, req: Request): PublicAppError | null {
  if (error instanceof multer.MulterError) {
    if (
      error.code === "LIMIT_FILE_SIZE" ||
      error.code === "LIMIT_FIELD_VALUE" ||
      error.code === "LIMIT_FIELD_KEY" ||
      error.code === "LIMIT_PART_COUNT" ||
      error.code === "LIMIT_FILE_COUNT" ||
      error.code === "LIMIT_FIELD_COUNT"
    ) {
      return new PublicAppError(
        413,
        "Multipart request body exceeds the maximum allowed byte budget.",
        "PAYLOAD_TOO_LARGE",
        {
          contentType: "multipart",
          reason: error.code,
          ...(error.field ? { field: error.field } : {}),
        }
      );
    }
    return null;
  }

  if (typeof error === "object" && error !== null) {
    const candidate = error as {
      type?: unknown;
      status?: unknown;
      statusCode?: unknown;
      limit?: unknown;
      length?: unknown;
    };
    const isTooLarge =
      candidate.type === "entity.too.large" ||
      candidate.status === 413 ||
      candidate.statusCode === 413;

    if (isTooLarge) {
      const contentType = classifyContentType(req.headers["content-type"]) ?? "binary";
      const limitBytes = typeof candidate.limit === "number" ? candidate.limit : 0;
      const receivedBytes = typeof candidate.length === "number" ? candidate.length : undefined;
      return createPayloadTooLargeError({
        contentType,
        limitBytes,
        receivedBytes,
      });
    }
  }

  return null;
}

export function createErrorMiddleware(logger: AppLogger) {
  return (error: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const normalized =
      error instanceof AppError || error instanceof HttpError
        ? error
        : normalizePayloadLimitError(error, req);

    if (normalized) {
      res.status(normalized.statusCode).json({
        success: false,
        error: {
          code: normalized.code,
          message: normalized.message,
          ...(normalized instanceof PublicAppError && normalized.details !== undefined
            ? { details: normalized.details }
            : {}),
        },
      });

      const authFailure = (normalized.details as { authFailure?: AuthFailureDetails } | undefined)
        ?.authFailure;

      if (normalized.statusCode === 401 && authFailure) {
        logger.warn("API authentication failure.", {
          method: req.method,
          path: req.path,
          reason: authFailure.reason,
          truncated_address: authFailure.truncatedAddress,
          failed_at: authFailure.failedAt,
          statusCode: normalized.statusCode,
        });
        return;
      }

      logger.warn("HTTP request failed.", {
        method: req.method,
        path: req.path,
        statusCode: normalized.statusCode,
        error: normalized.message,
      });

      return;
    }

    logger.error("Unhandled request error.", {
      method: req.method,
      path: req.path,
      statusCode: 500,
      error: error instanceof Error ? error.message : "Unknown error",
    });

    res.status(500).json({
      success: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error.",
      },
    });
  };
}
