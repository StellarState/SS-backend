import { randomUUID } from "crypto";
import { PublicAppError } from "../utils/http-error";

export interface OriginValidationError {
  origin: unknown;
  reason: string;
}

export interface OriginValidationResult {
  valid: boolean;
  normalized: string[];
  errors: OriginValidationError[];
}

export type CorsRotationAction = "stage" | "promote" | "rollback";

export interface CorsRotationAuditEntry {
  id: string;
  action: CorsRotationAction;
  actor: string;
  timestamp: string;
  version: number;
  previousCurrent: string[];
  previousNext: string[];
  currentOrigins: string[];
  nextOrigins: string[];
  reason: string | null;
}

export interface CorsOriginStatus {
  version: number;
  currentOrigins: string[];
  nextOrigins: string[];
  effectiveOrigins: string[];
  canRollback: boolean;
  updatedAt: string;
  updatedBy: string | null;
  auditTrail: CorsRotationAuditEntry[];
}

interface CorsSnapshot {
  currentOrigins: string[];
  nextOrigins: string[];
  updatedAt: string;
  updatedBy: string | null;
}

const MAX_AUDIT_ENTRIES = 100;
const MAX_ORIGINS_PER_SET = 100;
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

/**
 * Validates and canonicalizes a single CORS origin.
 * Rejects wildcards, non-HTTP(S) schemes, embedded credentials, paths, queries,
 * fragments, and trailing slashes.
 */
export function validateCorsOrigin(
  raw: unknown
): { ok: true; origin: string } | { ok: false; reason: string } {
  if (typeof raw !== "string") {
    return { ok: false, reason: "Origin must be a string." };
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: "Origin must not be empty." };
  }

  if (trimmed.includes("*")) {
    return { ok: false, reason: "Wildcard origins are not allowed." };
  }

  if (/\s/.test(trimmed)) {
    return { ok: false, reason: "Origin must not contain whitespace." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Origin is not a valid URL." };
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return {
      ok: false,
      reason: `Protocol '${parsed.protocol}' is not allowed; use http: or https:.`,
    };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Origin must not include embedded credentials." };
  }

  if (parsed.search || parsed.hash) {
    return { ok: false, reason: "Origin must not include query parameters or fragments." };
  }

  if (parsed.pathname !== "/" || trimmed.endsWith("/")) {
    return { ok: false, reason: "Origin must not include a path or trailing slash." };
  }

  if (!parsed.hostname) {
    return { ok: false, reason: "Origin must include a valid hostname." };
  }

  return { ok: true, origin: parsed.origin };
}

export function validateCorsOrigins(input: unknown): OriginValidationResult {
  if (!Array.isArray(input)) {
    return {
      valid: false,
      normalized: [],
      errors: [{ origin: input, reason: "Origins must be provided as an array of strings." }],
    };
  }

  if (input.length > MAX_ORIGINS_PER_SET) {
    return {
      valid: false,
      normalized: [],
      errors: [
        {
          origin: input.length,
          reason: `Origin set exceeds maximum allowed size of ${MAX_ORIGINS_PER_SET}.`,
        },
      ],
    };
  }

  const errors: OriginValidationError[] = [];
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const item of input) {
    const result = validateCorsOrigin(item);
    if (!result.ok) {
      errors.push({ origin: item, reason: result.reason });
      continue;
    }
    if (!seen.has(result.origin)) {
      seen.add(result.origin);
      normalized.push(result.origin);
    }
  }

  return {
    valid: errors.length === 0,
    normalized,
    errors,
  };
}

export function assertValidCorsOrigins(
  origins: string[],
  envName = "CORS_ALLOWED_ORIGINS"
): string[] {
  const result = validateCorsOrigins(origins);
  if (!result.valid) {
    const summary = result.errors.map((e) => `"${String(e.origin)}" (${e.reason})`).join("; ");
    throw new Error(`Invalid ${envName} configuration: ${summary}`);
  }
  return result.normalized;
}

export class CorsOriginService {
  private currentOrigins: string[];
  private nextOrigins: string[];
  private previousSnapshot: CorsSnapshot | null = null;
  private version = 1;
  private updatedAt: string;
  private updatedBy: string | null = null;
  private readonly auditTrail: CorsRotationAuditEntry[] = [];

  constructor(initial?: { currentOrigins?: string[]; nextOrigins?: string[] }) {
    this.currentOrigins = assertValidCorsOrigins(
      initial?.currentOrigins ?? [],
      "CORS_ALLOWED_ORIGINS"
    );
    this.nextOrigins = assertValidCorsOrigins(
      initial?.nextOrigins ?? [],
      "CORS_NEXT_ALLOWED_ORIGINS"
    );
    this.updatedAt = new Date().toISOString();
  }

  validate(origins: unknown): OriginValidationResult {
    return validateCorsOrigins(origins);
  }

  getEffectiveOrigins(): string[] {
    return Array.from(new Set([...this.currentOrigins, ...this.nextOrigins]));
  }

  isOriginAllowed(origin: string | undefined): boolean {
    if (!origin) {
      return false;
    }
    const checked = validateCorsOrigin(origin);
    if (!checked.ok) {
      return false;
    }
    return (
      this.currentOrigins.includes(checked.origin) || this.nextOrigins.includes(checked.origin)
    );
  }

  getStatus(): CorsOriginStatus {
    return {
      version: this.version,
      currentOrigins: [...this.currentOrigins],
      nextOrigins: [...this.nextOrigins],
      effectiveOrigins: this.getEffectiveOrigins(),
      canRollback: this.previousSnapshot !== null,
      updatedAt: this.updatedAt,
      updatedBy: this.updatedBy,
      auditTrail: this.auditTrail.map((entry) => ({
        ...entry,
        previousCurrent: [...entry.previousCurrent],
        previousNext: [...entry.previousNext],
        currentOrigins: [...entry.currentOrigins],
        nextOrigins: [...entry.nextOrigins],
      })),
    };
  }

  /**
   * Stages a candidate `next` origin set alongside `current` so active requests
   * retain existing origin behavior during transition.
   */
  stageNext(
    origins: unknown,
    actor: string,
    reason?: string | null
  ): { status: CorsOriginStatus; audit: CorsRotationAuditEntry } {
    const validation = validateCorsOrigins(origins);
    if (!validation.valid) {
      throw new PublicAppError(
        400,
        "One or more CORS origins are invalid.",
        "INVALID_CORS_ORIGIN",
        { errors: validation.errors }
      );
    }

    const previousCurrent = [...this.currentOrigins];
    const previousNext = [...this.nextOrigins];
    this.previousSnapshot = {
      currentOrigins: previousCurrent,
      nextOrigins: previousNext,
      updatedAt: this.updatedAt,
      updatedBy: this.updatedBy,
    };

    this.nextOrigins = validation.normalized;
    const audit = this.recordMutation("stage", actor, previousCurrent, previousNext, reason);
    return { status: this.getStatus(), audit };
  }

  /**
   * Promotes the staged `next` origins to become `current` and clears `next`.
   */
  promoteNext(
    actor: string,
    reason?: string | null
  ): { status: CorsOriginStatus; audit: CorsRotationAuditEntry } {
    if (this.nextOrigins.length === 0) {
      throw new PublicAppError(
        409,
        "No staged next CORS origins are available to promote.",
        "NO_STAGED_CORS_ORIGINS"
      );
    }

    const previousCurrent = [...this.currentOrigins];
    const previousNext = [...this.nextOrigins];
    this.previousSnapshot = {
      currentOrigins: previousCurrent,
      nextOrigins: previousNext,
      updatedAt: this.updatedAt,
      updatedBy: this.updatedBy,
    };

    this.currentOrigins = [...this.nextOrigins];
    this.nextOrigins = [];
    const audit = this.recordMutation("promote", actor, previousCurrent, previousNext, reason);
    return { status: this.getStatus(), audit };
  }

  /**
   * Rolls back to the immediately preceding origin snapshot.
   */
  rollback(
    actor: string,
    reason?: string | null
  ): { status: CorsOriginStatus; audit: CorsRotationAuditEntry } {
    if (!this.previousSnapshot) {
      throw new PublicAppError(
        409,
        "No previous CORS origin snapshot is available for rollback.",
        "NO_CORS_ROLLBACK_AVAILABLE"
      );
    }

    const previousCurrent = [...this.currentOrigins];
    const previousNext = [...this.nextOrigins];
    const target = this.previousSnapshot;

    this.previousSnapshot = {
      currentOrigins: previousCurrent,
      nextOrigins: previousNext,
      updatedAt: this.updatedAt,
      updatedBy: this.updatedBy,
    };
    this.currentOrigins = [...target.currentOrigins];
    this.nextOrigins = [...target.nextOrigins];

    const audit = this.recordMutation("rollback", actor, previousCurrent, previousNext, reason);
    return { status: this.getStatus(), audit };
  }

  private recordMutation(
    action: CorsRotationAction,
    actor: string,
    previousCurrent: string[],
    previousNext: string[],
    reason?: string | null
  ): CorsRotationAuditEntry {
    this.version += 1;
    this.updatedAt = new Date().toISOString();
    this.updatedBy = actor;

    const entry: CorsRotationAuditEntry = {
      id: randomUUID(),
      action,
      actor,
      timestamp: this.updatedAt,
      version: this.version,
      previousCurrent,
      previousNext,
      currentOrigins: [...this.currentOrigins],
      nextOrigins: [...this.nextOrigins],
      reason: reason?.trim() || null,
    };

    this.auditTrail.unshift(entry);
    if (this.auditTrail.length > MAX_AUDIT_ENTRIES) {
      this.auditTrail.length = MAX_AUDIT_ENTRIES;
    }

    return entry;
  }
}
