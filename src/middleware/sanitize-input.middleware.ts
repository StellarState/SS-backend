import type { NextFunction, Request, Response } from "express";
import sanitizeHtml from "sanitize-html";

type SanitizeFn = (
  dirty: string,
  options?: sanitizeHtml.IOptions
) => string;

const DEFAULT_MAX_DEPTH = 32;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [],
  allowedAttributes: {},
};

function resolveSanitizer(): SanitizeFn | null {
  if (typeof sanitizeHtml === "function") {
    return sanitizeHtml as unknown as SanitizeFn;
  }
  const candidate = (sanitizeHtml as unknown as { default?: unknown })?.default;
  return typeof candidate === "function" ? (candidate as SanitizeFn) : null;
}

const sanitizer = resolveSanitizer();

export function sanitizeString(input: string): string {
  if (sanitizer) {
    return sanitizer(input, SANITIZE_OPTIONS).trim();
  }
  // Fallback strip only if the library export shape is unexpected.
  return input.replace(/<[^>]*>/g, "").trim();
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  maxDepth: number
): unknown {
  if (typeof value === "string") {
    return sanitizeString(value);
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  if (
    Buffer.isBuffer(value) ||
    ArrayBuffer.isView(value) ||
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Map ||
    value instanceof Set
  ) {
    return value;
  }

  if (depth >= maxDepth || seen.has(value)) {
    return value;
  }

  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) =>
      sanitizeValue(item, seen, depth + 1, maxDepth)
    );
  }

  if (!isPlainObject(value)) {
    return value;
  }

  return sanitizeObject(value, seen, depth + 1, maxDepth);
}

function sanitizeObject(
  obj: Record<string, unknown>,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
  maxDepth = DEFAULT_MAX_DEPTH
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};

  for (const key of Object.keys(obj)) {
    if (DANGEROUS_KEYS.has(key)) {
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      continue;
    }
    sanitized[key] = sanitizeValue(obj[key], seen, depth + 1, maxDepth);
  }

  return sanitized;
}

function assignRequestQuery(req: Request, sanitizedQuery: Record<string, unknown>): void {
  try {
    (req as unknown as { query: Record<string, unknown> }).query = sanitizedQuery;
  } catch {
    Object.defineProperty(req, "query", {
      value: sanitizedQuery,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
}

export function sanitizeInputMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    if (Array.isArray(req.body)) {
      req.body = req.body.map((item) =>
        sanitizeValue(item, new WeakSet(), 1, DEFAULT_MAX_DEPTH)
      );
    } else if (isPlainObject(req.body)) {
      req.body = sanitizeObject(req.body as Record<string, unknown>);
    }
  }

  if (req.query && typeof req.query === "object") {
    const sanitizedQuery = sanitizeObject(req.query as Record<string, unknown>);
    assignRequestQuery(req, sanitizedQuery);
  }

  next();
}