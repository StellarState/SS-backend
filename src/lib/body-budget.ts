import type { NextFunction, Request, Response } from "express";
import { PublicAppError } from "../utils/http-error";

export const DEFAULT_JSON_BODY_LIMIT_BYTES = 1 * 1024 * 1024; // 1 MiB
export const DEFAULT_MULTIPART_BODY_LIMIT_BYTES = 10 * 1024 * 1024; // 10 MiB (matches IPFS_MAX_FILE_SIZE_MB=10)
/** Allowance for multipart boundary and part-header framing around a boundary-sized file. */
export const MULTIPART_FRAMING_OVERHEAD_BYTES = 16 * 1024; // 16 KiB

export type BodyBudgetContentType = "json" | "multipart" | "binary";

export interface RequestBodyBudgets {
  jsonBytes: number;
  multipartBytes: number;
}

const SIZE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1024,
  kib: 1024,
  mb: 1024 * 1024,
  mib: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  gib: 1024 * 1024 * 1024,
};

/**
 * Parses a positive byte budget from either a numeric byte count or a unit
 * string such as "1mb", "512kb", or "1048576".
 */
export function parseByteBudget(
  value: string | number | undefined,
  fallbackBytes: number,
  envName: string
): number {
  if (value === undefined || value === "") {
    return fallbackBytes;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
      throw new Error(
        `Invalid ${envName} value "${value}". Expected a positive integer byte count.`
      );
    }
    return value;
  }

  const trimmed = value.trim().toLowerCase();
  if (!trimmed) {
    return fallbackBytes;
  }

  if (/^\d+$/.test(trimmed)) {
    const bytes = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) {
      throw new Error(
        `Invalid ${envName} value "${value}". Expected a positive integer byte count.`
      );
    }
    return bytes;
  }

  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib)$/);
  if (!match) {
    throw new Error(
      `Invalid ${envName} value "${value}". Expected positive bytes or a size with unit (b, kb, mb, gb).`
    );
  }

  const amount = Number.parseFloat(match[1]);
  const multiplier = SIZE_UNITS[match[2]];
  const bytes = Math.floor(amount * multiplier);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error(`Invalid ${envName} value "${value}". Computed byte budget must be positive.`);
  }

  return bytes;
}

export function resolveRequestBodyBudgets(options?: {
  jsonBytes?: number;
  multipartBytes?: number;
  bodySizeLimit?: string;
  ipfsMaxFileSizeMB?: number;
}): RequestBodyBudgets {
  const fallbackJson = parseByteBudget(
    options?.bodySizeLimit,
    DEFAULT_JSON_BODY_LIMIT_BYTES,
    "HTTP_BODY_SIZE_LIMIT"
  );
  const fallbackMultipart =
    options?.ipfsMaxFileSizeMB !== undefined
      ? Math.floor(options.ipfsMaxFileSizeMB * 1024 * 1024)
      : DEFAULT_MULTIPART_BODY_LIMIT_BYTES;

  const jsonBytes = parseByteBudget(options?.jsonBytes, fallbackJson, "HTTP_JSON_BODY_LIMIT_BYTES");
  const multipartBytes = parseByteBudget(
    options?.multipartBytes,
    fallbackMultipart,
    "HTTP_MULTIPART_BODY_LIMIT_BYTES"
  );

  return { jsonBytes, multipartBytes };
}

export function createPayloadTooLargeError(params: {
  contentType: BodyBudgetContentType;
  limitBytes: number;
  receivedBytes?: number;
  message?: string;
}): PublicAppError {
  const details: Record<string, unknown> = {
    contentType: params.contentType,
    limitBytes: params.limitBytes,
  };
  if (params.receivedBytes !== undefined) {
    details.receivedBytes = params.receivedBytes;
  }

  const defaultMessage =
    params.contentType === "multipart"
      ? `Multipart request body exceeds the maximum allowed size of ${params.limitBytes} bytes.`
      : params.contentType === "json"
        ? `JSON request body exceeds the maximum allowed size of ${params.limitBytes} bytes.`
        : `Request body exceeds the maximum allowed size of ${params.limitBytes} bytes.`;

  return new PublicAppError(413, params.message ?? defaultMessage, "PAYLOAD_TOO_LARGE", details);
}

export function classifyContentType(
  rawContentType: string | undefined
): BodyBudgetContentType | null {
  if (!rawContentType) {
    return null;
  }
  const mime = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "application/json" || mime.endsWith("+json")) {
    return "json";
  }
  if (mime === "multipart/form-data") {
    return "multipart";
  }
  return null;
}

/**
 * Early Content-Length guard that rejects clearly oversized JSON or multipart
 * requests before body parsers, business logic, or storage layers execute.
 * Exact streaming limits are also enforced by express.json({ limit }) and multer.
 */
export function createContentTypeByteBudgetMiddleware(budgets: RequestBodyBudgets) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const contentType = classifyContentType(req.headers["content-type"]);
    if (!contentType) {
      next();
      return;
    }

    const rawLength = req.headers["content-length"];
    if (typeof rawLength !== "string" || !/^\d+$/.test(rawLength.trim())) {
      next();
      return;
    }

    const receivedBytes = Number.parseInt(rawLength.trim(), 10);
    if (contentType === "json" && receivedBytes > budgets.jsonBytes) {
      next(
        createPayloadTooLargeError({
          contentType: "json",
          limitBytes: budgets.jsonBytes,
          receivedBytes,
        })
      );
      return;
    }

    if (
      contentType === "multipart" &&
      receivedBytes > budgets.multipartBytes + MULTIPART_FRAMING_OVERHEAD_BYTES
    ) {
      next(
        createPayloadTooLargeError({
          contentType: "multipart",
          limitBytes: budgets.multipartBytes,
          receivedBytes,
        })
      );
      return;
    }

    next();
  };
}
