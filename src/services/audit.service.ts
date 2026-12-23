import { createHash, randomUUID } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";
import { AuditLog } from "../models/AuditLog.model";
import { AppError } from "../utils/http-error";

const AUDIT_CHAIN_LOCK = 869_001;
const SECRET_KEY = /(authorization|token|password|secret|api.?key|private.?key|credential)/i;
const PAGE_MAX = 100;

export interface AuditEntryInput {
  actor: string;
  action: string;
  resource: string;
  before?: unknown;
  after?: unknown;
}

export interface AuditLogFilters {
  actor?: string;
  action?: string;
  resource?: string;
  from?: Date;
  to?: Date;
  cursor?: string;
  limit?: number;
}

export function sanitizeAuditValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(sanitizeAuditValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      SECRET_KEY.test(key) ? "[REDACTED]" : sanitizeAuditValue(item),
    ])
  );
}

function hashEntry(entry: Omit<AuditLog, "hash">): string {
  const stable = (value: unknown): unknown => {
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, item]) => [key, stable(item)])
      );
    }
    return value;
  };
  const canonical = JSON.stringify({
    id: entry.id,
    actor: entry.actor,
    action: entry.action,
    resource: entry.resource,
    before: stable(entry.before),
    after: stable(entry.after),
    prevHash: entry.prevHash,
    createdAt: entry.createdAt.toISOString(),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export class AuditService {
  constructor(private readonly dataSource: DataSource) {}

  async record(input: AuditEntryInput): Promise<AuditLog> {
    return this.dataSource.transaction((manager) => this.recordWithManager(manager, input));
  }

  async recordWithManager(manager: EntityManager, input: AuditEntryInput): Promise<AuditLog> {
    if (this.dataSource.options.type === "postgres") {
      await manager.query("SELECT pg_advisory_xact_lock($1)", [AUDIT_CHAIN_LOCK]);
    }
    const repository = manager.getRepository(AuditLog);
    const previous = await repository.findOne({ order: { createdAt: "DESC", id: "DESC" } });
    const now = Date.now();
    const createdAt = new Date(previous ? Math.max(now, previous.createdAt.getTime() + 1) : now);
    const entry = repository.create({
      id: randomUUID(),
      actor: input.actor,
      action: input.action,
      resource: input.resource,
      before: sanitizeAuditValue(input.before ?? null),
      after: sanitizeAuditValue(input.after ?? null),
      prevHash: previous?.hash ?? null,
      createdAt,
    });
    entry.hash = hashEntry(entry);
    return repository.save(entry);
  }

  async list(filters: AuditLogFilters = {}) {
    const limit = filters.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) {
      throw new AppError(
        400,
        `limit must be an integer between 1 and ${PAGE_MAX}.`,
        "INVALID_LIMIT"
      );
    }
    const repository = this.dataSource.getRepository(AuditLog);
    const query = repository
      .createQueryBuilder("audit")
      .orderBy("audit.createdAt", "DESC")
      .addOrderBy("audit.id", "DESC")
      .take(limit + 1);
    if (filters.actor) query.andWhere("audit.actor = :actor", { actor: filters.actor });
    if (filters.action) query.andWhere("audit.action = :action", { action: filters.action });
    if (filters.resource)
      query.andWhere("audit.resource LIKE :resource", { resource: `%${filters.resource}%` });
    if (filters.from) query.andWhere("audit.createdAt >= :from", { from: filters.from });
    if (filters.to) query.andWhere("audit.createdAt <= :to", { to: filters.to });
    if (filters.cursor) {
      const cursor = await repository.findOneBy({ id: filters.cursor });
      if (!cursor) throw new AppError(400, "Invalid audit log cursor.", "INVALID_CURSOR");
      query.andWhere(
        "(audit.createdAt < :cursorDate OR (audit.createdAt = :cursorDate AND audit.id < :cursorId))",
        { cursorDate: cursor.createdAt, cursorId: cursor.id }
      );
    }
    const rows = await query.getMany();
    const items = rows.slice(0, limit);
    return {
      items,
      nextCursor: rows.length > limit ? (items[items.length - 1]?.id ?? null) : null,
      limit,
    };
  }

  async verify(): Promise<{ valid: boolean; checked: number; firstBrokenId: string | null }> {
    const entries = await this.dataSource.getRepository(AuditLog).find({
      order: { createdAt: "ASC", id: "ASC" },
    });
    let previousHash: string | null = null;
    for (const entry of entries) {
      const { hash, ...content } = entry;
      if (entry.prevHash !== previousHash || hashEntry(content) !== hash) {
        return { valid: false, checked: entries.indexOf(entry) + 1, firstBrokenId: entry.id };
      }
      previousHash = hash;
    }
    return { valid: true, checked: entries.length, firstBrokenId: null };
  }
}
