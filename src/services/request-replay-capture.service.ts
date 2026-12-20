import { randomUUID } from "crypto";
import { ServiceError } from "../utils/service-error";

export const AUTHORIZED_SUPPORT_ROLES = new Set(["support", "admin", "super_admin"]);
export const DEFAULT_REPLAY_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const MAX_REPLAY_TTL_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_MAX_REPLAY_BUNDLES = 500;
export const DEFAULT_CLEANUP_BATCH_LIMIT = 100;

const SENSITIVE_HEADER_KEYS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-admin-key",
  "x-api-key",
  "x-webhook-signature",
  "x-auth-token",
]);

const SENSITIVE_FIELD_PATTERN =
  /(secret|token|password|passwd|pwd|private|apikey|api_key|jwt|mnemonic|seed|signature|ssn|tax_id|cvv|card_number|bank_account|iban|routing|email|phone|address_line)/i;

const REDACTED = "[REDACTED]";

export interface SupportActor {
  id: string;
  role: string;
  scopes?: string[];
}

export interface CaptureReplayBundleInput {
  actor: SupportActor;
  correlationId: string;
  authorizationScope: string;
  method: string;
  path: string;
  headers?: Record<string, string | string[] | undefined>;
  query?: Record<string, unknown>;
  body?: unknown;
  responseStatus?: number;
  errorCode?: string | null;
  ttlMs?: number;
  deleteAfterUse?: boolean;
}

export interface RedactedReplayBundle {
  readonly id: string;
  readonly correlationId: string;
  readonly authorizationScope: string;
  readonly createdBy: string;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
  readonly body: unknown;
  readonly responseStatus: number | null;
  readonly errorCode: string | null;
  readonly deleteAfterUse: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export function isAuthorizedSupportRole(role: string | undefined | null): boolean {
  if (!role) return false;
  return AUTHORIZED_SUPPORT_ROLES.has(role.trim().toLowerCase());
}

export function redactReplayHeaders(
  headers?: Record<string, string | string[] | undefined>
): Record<string, string> {
  if (!headers) return {};
  const result: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.toLowerCase();
    if (SENSITIVE_HEADER_KEYS.has(key) || SENSITIVE_FIELD_PATTERN.test(key)) {
      result[key] = REDACTED;
      continue;
    }
    if (rawVal === undefined) continue;
    result[key] = Array.isArray(rawVal) ? rawVal.join(", ") : String(rawVal);
  }
  return result;
}

export function redactReplayValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    // Redact inline Bearer tokens or Stellar secret seeds (S + 55 base32 chars)
    if (/^Bearer\s+\S+/i.test(value) || /^S[A-Z2-7]{55}$/.test(value.trim())) {
      return REDACTED;
    }
    return value;
  }
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactReplayValue(item, depth + 1));
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_FIELD_PATTERN.test(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = redactReplayValue(val, depth + 1);
    }
  }
  return out;
}

export interface RequestReplayCaptureServiceDependencies {
  enabled?: boolean;
  defaultTtlMs?: number;
  maxBundles?: number;
  now?: () => Date;
}

/**
 * Opt-in, redacted support diagnostic replay capture bound to correlation ID
 * and authorization scope with short retention, delete-after-use, and bounded
 * cleanup.
 */
export class RequestReplayCaptureService {
  private readonly enabled: boolean;
  private readonly defaultTtlMs: number;
  private readonly maxBundles: number;
  private readonly now: () => Date;
  private readonly bundles = new Map<string, RedactedReplayBundle>();

  constructor(deps: RequestReplayCaptureServiceDependencies = {}) {
    this.enabled = deps.enabled ?? false;
    this.defaultTtlMs = Math.min(
      Math.max(1000, deps.defaultTtlMs ?? DEFAULT_REPLAY_TTL_MS),
      MAX_REPLAY_TTL_MS
    );
    this.maxBundles = Math.max(1, deps.maxBundles ?? DEFAULT_MAX_REPLAY_BUNDLES);
    this.now = deps.now ?? (() => new Date());
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  capture(input: CaptureReplayBundleInput): RedactedReplayBundle {
    if (!this.enabled) {
      throw new ServiceError(
        "REPLAY_CAPTURE_DISABLED",
        "Request replay capture is opt-in and currently disabled.",
        403
      );
    }

    this.assertAuthorizedSupport(input.actor, input.authorizationScope);

    const correlationId = input.correlationId?.trim();
    const authorizationScope = input.authorizationScope?.trim();
    if (!correlationId) {
      throw new ServiceError("INVALID_REPLAY_BUNDLE", "correlationId is required.", 400);
    }
    if (!authorizationScope) {
      throw new ServiceError("INVALID_REPLAY_BUNDLE", "authorizationScope is required.", 400);
    }

    const ttlMs = input.ttlMs ?? this.defaultTtlMs;
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_REPLAY_TTL_MS) {
      throw new ServiceError(
        "INVALID_REPLAY_TTL",
        `ttlMs must be a positive integer not exceeding ${MAX_REPLAY_TTL_MS}ms.`,
        400
      );
    }

    // Enforce bounded capacity by cleaning expired items first, then evicting oldest if full
    if (this.bundles.size >= this.maxBundles) {
      this.cleanupExpired(DEFAULT_CLEANUP_BATCH_LIMIT);
      if (this.bundles.size >= this.maxBundles) {
        const oldestKey = this.bundles.keys().next().value;
        if (oldestKey !== undefined) {
          this.bundles.delete(oldestKey);
        }
      }
    }

    const createdAt = this.now();
    const expiresAt = new Date(createdAt.getTime() + ttlMs);

    const bundle: RedactedReplayBundle = Object.freeze({
      id: randomUUID(),
      correlationId,
      authorizationScope,
      createdBy: input.actor.id,
      method: input.method.toUpperCase(),
      path: input.path,
      headers: Object.freeze(redactReplayHeaders(input.headers)),
      query: Object.freeze((redactReplayValue(input.query ?? {}) as Record<string, unknown>) ?? {}),
      body: redactReplayValue(input.body ?? null),
      responseStatus: input.responseStatus ?? null,
      errorCode: input.errorCode ?? null,
      deleteAfterUse: input.deleteAfterUse ?? true,
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    });

    this.bundles.set(bundle.id, bundle);
    return bundle;
  }

  readBundle(
    bundleId: string,
    actor: SupportActor,
    expectedCorrelationId?: string
  ): RedactedReplayBundle {
    if (!isAuthorizedSupportRole(actor.role)) {
      throw new ServiceError(
        "SUPPORT_ROLE_REQUIRED",
        "Only authorized support roles can access replay diagnostic bundles.",
        403
      );
    }

    const bundle = this.bundles.get(bundleId);
    if (!bundle) {
      throw new ServiceError("REPLAY_BUNDLE_NOT_FOUND", "Replay bundle not found.", 404);
    }

    if (this.now().getTime() >= new Date(bundle.expiresAt).getTime()) {
      this.bundles.delete(bundleId);
      throw new ServiceError(
        "REPLAY_BUNDLE_EXPIRED",
        "Replay diagnostic bundle has expired and is no longer accessible.",
        410
      );
    }

    this.assertAuthorizedSupport(actor, bundle.authorizationScope);

    if (expectedCorrelationId && expectedCorrelationId.trim() !== bundle.correlationId) {
      throw new ServiceError(
        "CORRELATION_ID_MISMATCH",
        "Replay bundle does not match the requested correlation ID.",
        403
      );
    }

    if (bundle.deleteAfterUse) {
      this.bundles.delete(bundleId);
    }

    return bundle;
  }

  deleteBundle(bundleId: string, actor: SupportActor): boolean {
    if (!isAuthorizedSupportRole(actor.role)) {
      throw new ServiceError(
        "SUPPORT_ROLE_REQUIRED",
        "Only authorized support roles can delete replay diagnostic bundles.",
        403
      );
    }
    return this.bundles.delete(bundleId);
  }

  /**
   * Bounded retention cleanup: inspects and removes at most `batchLimit`
   * expired bundles per invocation so cleanup never blocks the event loop.
   */
  cleanupExpired(batchLimit = DEFAULT_CLEANUP_BATCH_LIMIT): {
    removedCount: number;
    remainingCount: number;
    bounded: boolean;
  } {
    const limit = Math.max(1, batchLimit);
    const nowMs = this.now().getTime();
    let removedCount = 0;
    let moreExpiredRemain = false;

    for (const [id, bundle] of this.bundles.entries()) {
      if (nowMs >= new Date(bundle.expiresAt).getTime()) {
        if (removedCount < limit) {
          this.bundles.delete(id);
          removedCount += 1;
        } else {
          moreExpiredRemain = true;
          break;
        }
      }
    }

    return {
      removedCount,
      remainingCount: this.bundles.size,
      bounded: moreExpiredRemain,
    };
  }

  size(): number {
    return this.bundles.size;
  }

  private assertAuthorizedSupport(actor: SupportActor, requiredScope: string): void {
    if (!isAuthorizedSupportRole(actor.role)) {
      throw new ServiceError(
        "SUPPORT_ROLE_REQUIRED",
        "Only authorized support roles can create or read replay diagnostic bundles.",
        403
      );
    }

    if (
      actor.scopes &&
      actor.scopes.length > 0 &&
      !actor.scopes.includes(requiredScope) &&
      !actor.scopes.includes("*")
    ) {
      throw new ServiceError(
        "REPLAY_SCOPE_FORBIDDEN",
        `Actor lacks authorization scope '${requiredScope}' for this diagnostic bundle.`,
        403
      );
    }
  }
}
