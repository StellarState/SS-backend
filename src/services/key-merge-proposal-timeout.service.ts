import { randomUUID } from "crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { KeyMergeProposalStatus } from "../models/KeyMergeProposal.model";
import type { AppLogger } from "../observability/logger";
import { logger as globalLogger } from "../observability/logger";
import { ServiceError } from "../utils/service-error";

export const DEFAULT_PROPOSAL_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_REVIEW_DEADLINE_MS = 48 * 60 * 60 * 1000; // 48 hours

export interface KeyMergeTimeoutConfig {
  proposalTimeoutMs?: number;
  reviewDeadlineMs?: number;
}

export interface ManagedKeyMergeProposal {
  id: string;
  proposalId: string;
  keyId: string;
  sourceKeyId: string | null;
  targetKeyId: string | null;
  conversionRatio: string;
  voteThreshold: string;
  status: KeyMergeProposalStatus;
  proposedAt: string;
  reviewDeadline: string;
  votingDeadline: string;
  expiredAt: string | null;
  executedAt: string | null;
  renewedFromProposalId: string | null;
  affectedUsers: string[];
}

export type KeyMergeAuditAction =
  "created" | "expired" | "executed" | "renewed" | "execution_blocked";

export interface KeyMergeAuditEntry {
  id: string;
  proposalId: string;
  action: KeyMergeAuditAction;
  actor: string;
  timestamp: string;
  details: Record<string, unknown>;
}

export interface KeyMergeTimeoutNotification {
  proposalId: string;
  keyId: string;
  recipientUserId: string;
  type: "KEY_MERGE_PROPOSAL_EXPIRED" | "KEY_MERGE_PROPOSAL_RENEWED";
  message: string;
  occurredAt: string;
}

export interface KeyMergeTimeoutStore {
  getProposal(proposalId: string): Promise<ManagedKeyMergeProposal | null>;
  listProposals(): Promise<ManagedKeyMergeProposal[]>;
  saveProposal(proposal: ManagedKeyMergeProposal): Promise<void>;
  /**
   * Atomically transitions a proposal from `pending` to `expired` if it is
   * still `pending`. Returns `true` only for the winning caller.
   */
  compareAndExpire(proposalId: string, expiredAt: string): Promise<boolean>;
  appendAudit(entry: KeyMergeAuditEntry): Promise<void>;
  listAudit(proposalId?: string): Promise<KeyMergeAuditEntry[]>;
}

export class InMemoryKeyMergeTimeoutStore implements KeyMergeTimeoutStore {
  private readonly proposals = new Map<string, ManagedKeyMergeProposal>();
  private readonly audit: KeyMergeAuditEntry[] = [];

  async getProposal(proposalId: string): Promise<ManagedKeyMergeProposal | null> {
    const found = this.proposals.get(proposalId);
    return found ? { ...found, affectedUsers: [...found.affectedUsers] } : null;
  }

  async listProposals(): Promise<ManagedKeyMergeProposal[]> {
    return Array.from(this.proposals.values()).map((p) => ({
      ...p,
      affectedUsers: [...p.affectedUsers],
    }));
  }

  async saveProposal(proposal: ManagedKeyMergeProposal): Promise<void> {
    this.proposals.set(proposal.proposalId, {
      ...proposal,
      affectedUsers: [...proposal.affectedUsers],
    });
  }

  async compareAndExpire(proposalId: string, expiredAt: string): Promise<boolean> {
    const existing = this.proposals.get(proposalId);
    if (!existing || existing.status !== "pending") {
      return false;
    }
    this.proposals.set(proposalId, {
      ...existing,
      status: "expired",
      expiredAt,
    });
    return true;
  }

  async appendAudit(entry: KeyMergeAuditEntry): Promise<void> {
    this.audit.push({ ...entry, details: { ...entry.details } });
  }

  async listAudit(proposalId?: string): Promise<KeyMergeAuditEntry[]> {
    const list = proposalId ? this.audit.filter((e) => e.proposalId === proposalId) : this.audit;
    return list.map((e) => ({ ...e, details: { ...e.details } }));
  }
}

interface PersistedTimeoutState {
  proposals: Record<string, ManagedKeyMergeProposal>;
  audit: KeyMergeAuditEntry[];
}

/**
 * Restart-safe file-backed store using atomic temp-file write + rename.
 */
export class FileKeyMergeTimeoutStore implements KeyMergeTimeoutStore {
  constructor(private readonly filePath: string) {}

  private read(): PersistedTimeoutState {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedTimeoutState>;
      return {
        proposals: parsed.proposals && typeof parsed.proposals === "object" ? parsed.proposals : {},
        audit: Array.isArray(parsed.audit) ? parsed.audit : [],
      };
    } catch {
      return { proposals: {}, audit: [] };
    }
  }

  private write(state: PersistedTimeoutState): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  async getProposal(proposalId: string): Promise<ManagedKeyMergeProposal | null> {
    const found = this.read().proposals[proposalId];
    return found ? { ...found, affectedUsers: [...found.affectedUsers] } : null;
  }

  async listProposals(): Promise<ManagedKeyMergeProposal[]> {
    return Object.values(this.read().proposals).map((p) => ({
      ...p,
      affectedUsers: [...p.affectedUsers],
    }));
  }

  async saveProposal(proposal: ManagedKeyMergeProposal): Promise<void> {
    const state = this.read();
    state.proposals[proposal.proposalId] = {
      ...proposal,
      affectedUsers: [...proposal.affectedUsers],
    };
    this.write(state);
  }

  async compareAndExpire(proposalId: string, expiredAt: string): Promise<boolean> {
    const state = this.read();
    const existing = state.proposals[proposalId];
    if (!existing || existing.status !== "pending") {
      return false;
    }
    state.proposals[proposalId] = {
      ...existing,
      status: "expired",
      expiredAt,
    };
    this.write(state);
    return true;
  }

  async appendAudit(entry: KeyMergeAuditEntry): Promise<void> {
    const state = this.read();
    state.audit.push({ ...entry, details: { ...entry.details } });
    this.write(state);
  }

  async listAudit(proposalId?: string): Promise<KeyMergeAuditEntry[]> {
    const audit = this.read().audit;
    const list = proposalId ? audit.filter((e) => e.proposalId === proposalId) : audit;
    return list.map((e) => ({ ...e, details: { ...e.details } }));
  }
}

export function isProposalPastDeadline(
  proposal: Pick<ManagedKeyMergeProposal, "status" | "votingDeadline" | "reviewDeadline">,
  now: Date
): { expired: boolean; reason: "status_expired" | "review_deadline" | "voting_deadline" | null } {
  if (proposal.status === "expired") {
    return { expired: true, reason: "status_expired" };
  }
  if (proposal.status !== "pending") {
    return { expired: false, reason: null };
  }
  const nowMs = now.getTime();
  const reviewMs = new Date(proposal.reviewDeadline).getTime();
  const votingMs = new Date(proposal.votingDeadline).getTime();

  if (Number.isFinite(votingMs) && nowMs >= votingMs) {
    return { expired: true, reason: "voting_deadline" };
  }
  if (Number.isFinite(reviewMs) && nowMs >= reviewMs) {
    return { expired: true, reason: "review_deadline" };
  }
  return { expired: false, reason: null };
}

export interface KeyMergeProposalTimeoutServiceDependencies {
  store?: KeyMergeTimeoutStore;
  config?: KeyMergeTimeoutConfig;
  notify?: (notification: KeyMergeTimeoutNotification) => Promise<void> | void;
  logger?: AppLogger;
  now?: () => Date;
}

export class KeyMergeProposalTimeoutService {
  private readonly store: KeyMergeTimeoutStore;
  private readonly proposalTimeoutMs: number;
  private readonly reviewDeadlineMs: number;
  private readonly notify?: (notification: KeyMergeTimeoutNotification) => Promise<void> | void;
  private readonly logger: AppLogger;
  private readonly now: () => Date;

  constructor(deps: KeyMergeProposalTimeoutServiceDependencies = {}) {
    const proposalTimeoutMs = deps.config?.proposalTimeoutMs ?? DEFAULT_PROPOSAL_TIMEOUT_MS;
    const reviewDeadlineMs = deps.config?.reviewDeadlineMs ?? DEFAULT_REVIEW_DEADLINE_MS;

    if (!Number.isSafeInteger(proposalTimeoutMs) || proposalTimeoutMs <= 0) {
      throw new ServiceError(
        "INVALID_MERGE_TIMEOUT_CONFIG",
        "proposalTimeoutMs must be a positive integer.",
        400
      );
    }
    if (!Number.isSafeInteger(reviewDeadlineMs) || reviewDeadlineMs <= 0) {
      throw new ServiceError(
        "INVALID_MERGE_TIMEOUT_CONFIG",
        "reviewDeadlineMs must be a positive integer.",
        400
      );
    }

    this.store = deps.store ?? new InMemoryKeyMergeTimeoutStore();
    this.proposalTimeoutMs = proposalTimeoutMs;
    this.reviewDeadlineMs = reviewDeadlineMs;
    this.notify = deps.notify;
    this.logger = (deps.logger ?? globalLogger).child({
      component: "key-merge-proposal-timeout",
    });
    this.now = deps.now ?? (() => new Date());
  }

  async createProposal(input: {
    proposalId?: string;
    keyId: string;
    sourceKeyId?: string | null;
    targetKeyId?: string | null;
    conversionRatio: string;
    voteThreshold: string;
    affectedUsers: string[];
    actor: string;
    proposalTimeoutMs?: number;
    reviewDeadlineMs?: number;
    renewedFromProposalId?: string | null;
  }): Promise<ManagedKeyMergeProposal> {
    const createdAt = this.now();
    const proposalTtl = input.proposalTimeoutMs ?? this.proposalTimeoutMs;
    const reviewTtl = input.reviewDeadlineMs ?? this.reviewDeadlineMs;

    if (!Number.isSafeInteger(proposalTtl) || proposalTtl <= 0) {
      throw new ServiceError(
        "INVALID_MERGE_TIMEOUT_CONFIG",
        "proposalTimeoutMs must be a positive integer.",
        400
      );
    }
    if (!Number.isSafeInteger(reviewTtl) || reviewTtl <= 0) {
      throw new ServiceError(
        "INVALID_MERGE_TIMEOUT_CONFIG",
        "reviewDeadlineMs must be a positive integer.",
        400
      );
    }

    const proposalId = input.proposalId?.trim() || `merge-${randomUUID()}`;
    const existing = await this.store.getProposal(proposalId);
    if (existing) {
      throw new ServiceError(
        "MERGE_PROPOSAL_ALREADY_EXISTS",
        `Proposal '${proposalId}' already exists.`,
        409
      );
    }

    const uniqueUsers = Array.from(
      new Set(input.affectedUsers.map((u) => u.trim()).filter(Boolean))
    );
    const proposal: ManagedKeyMergeProposal = {
      id: randomUUID(),
      proposalId,
      keyId: input.keyId,
      sourceKeyId: input.sourceKeyId ?? null,
      targetKeyId: input.targetKeyId ?? null,
      conversionRatio: input.conversionRatio,
      voteThreshold: input.voteThreshold,
      status: "pending",
      proposedAt: createdAt.toISOString(),
      reviewDeadline: new Date(createdAt.getTime() + reviewTtl).toISOString(),
      votingDeadline: new Date(createdAt.getTime() + proposalTtl).toISOString(),
      expiredAt: null,
      executedAt: null,
      renewedFromProposalId: input.renewedFromProposalId ?? null,
      affectedUsers: uniqueUsers,
    };

    await this.store.saveProposal(proposal);
    await this.store.appendAudit({
      id: randomUUID(),
      proposalId: proposal.proposalId,
      action: "created",
      actor: input.actor,
      timestamp: createdAt.toISOString(),
      details: {
        keyId: proposal.keyId,
        reviewDeadline: proposal.reviewDeadline,
        votingDeadline: proposal.votingDeadline,
        renewedFromProposalId: proposal.renewedFromProposalId,
      },
    });

    return proposal;
  }

  /**
   * Atomically expires all pending proposals whose review or voting deadline
   * has passed, emits deduplicated notifications to affected users, and appends
   * audit records. Safe across concurrent sweeps and worker restarts.
   */
  async expireDueProposals(
    actor = "timeout-worker"
  ): Promise<{ expiredProposalIds: string[]; notificationsSent: number }> {
    const now = this.now();
    const nowIso = now.toISOString();
    const all = await this.store.listProposals();

    const expiredProposalIds: string[] = [];
    let notificationsSent = 0;

    for (const proposal of all) {
      if (proposal.status !== "pending") {
        continue;
      }

      const check = isProposalPastDeadline(proposal, now);
      if (!check.expired) {
        continue;
      }

      // Atomic conditional transition: only the winning caller audits and notifies
      const transitioned = await this.store.compareAndExpire(proposal.proposalId, nowIso);
      if (!transitioned) {
        continue;
      }

      expiredProposalIds.push(proposal.proposalId);

      await this.store.appendAudit({
        id: randomUUID(),
        proposalId: proposal.proposalId,
        action: "expired",
        actor,
        timestamp: nowIso,
        details: {
          reason: check.reason,
          reviewDeadline: proposal.reviewDeadline,
          votingDeadline: proposal.votingDeadline,
        },
      });

      this.logger.info("Key merge proposal expired automatically.", {
        proposalId: proposal.proposalId,
        keyId: proposal.keyId,
        reason: check.reason,
      });

      if (this.notify) {
        for (const userId of proposal.affectedUsers) {
          await this.notify({
            proposalId: proposal.proposalId,
            keyId: proposal.keyId,
            recipientUserId: userId,
            type: "KEY_MERGE_PROPOSAL_EXPIRED",
            message: `Key merge proposal ${proposal.proposalId} expired (${check.reason}).`,
            occurredAt: nowIso,
          });
          notificationsSent += 1;
        }
      }
    }

    return { expiredProposalIds, notificationsSent };
  }

  /**
   * Executes a pending proposal only if it has not expired. If its deadline has
   * already elapsed, atomically transitions it to `expired` and refuses execution.
   */
  async executeProposal(proposalId: string, actor: string): Promise<ManagedKeyMergeProposal> {
    const proposal = await this.store.getProposal(proposalId);
    if (!proposal) {
      throw new ServiceError("MERGE_PROPOSAL_NOT_FOUND", "Key merge proposal not found.", 404);
    }

    const now = this.now();
    const nowIso = now.toISOString();
    const check = isProposalPastDeadline(proposal, now);

    if (check.expired) {
      if (proposal.status === "pending") {
        const transitioned = await this.store.compareAndExpire(proposal.proposalId, nowIso);
        if (transitioned) {
          await this.store.appendAudit({
            id: randomUUID(),
            proposalId: proposal.proposalId,
            action: "expired",
            actor,
            timestamp: nowIso,
            details: { reason: check.reason, triggeredDuring: "execute" },
          });
        }
      }

      await this.store.appendAudit({
        id: randomUUID(),
        proposalId: proposal.proposalId,
        action: "execution_blocked",
        actor,
        timestamp: nowIso,
        details: { reason: check.reason },
      });

      throw new ServiceError(
        "MERGE_PROPOSAL_EXPIRED",
        `Key merge proposal '${proposalId}' has expired and cannot be executed.`,
        409
      );
    }

    if (proposal.status !== "pending" && proposal.status !== "approved") {
      throw new ServiceError(
        "MERGE_PROPOSAL_INVALID_STATE",
        `Key merge proposal '${proposalId}' cannot execute from status '${proposal.status}'.`,
        409
      );
    }

    const updated: ManagedKeyMergeProposal = {
      ...proposal,
      status: "executed",
      executedAt: nowIso,
    };
    await this.store.saveProposal(updated);
    await this.store.appendAudit({
      id: randomUUID(),
      proposalId: proposal.proposalId,
      action: "executed",
      actor,
      timestamp: nowIso,
      details: { keyId: proposal.keyId },
    });

    return updated;
  }

  /**
   * Renewing an expired proposal creates a brand-new proposal identity linked
   * back via `renewedFromProposalId`, keeping the expired proposal immutable
   * in audit history.
   */
  async renewProposal(
    expiredProposalId: string,
    actor: string,
    overrides?: { proposalTimeoutMs?: number; reviewDeadlineMs?: number }
  ): Promise<ManagedKeyMergeProposal> {
    const existing = await this.store.getProposal(expiredProposalId);
    if (!existing) {
      throw new ServiceError("MERGE_PROPOSAL_NOT_FOUND", "Key merge proposal not found.", 404);
    }

    const now = this.now();
    const check = isProposalPastDeadline(existing, now);
    if (existing.status === "pending" && check.expired) {
      await this.store.compareAndExpire(existing.proposalId, now.toISOString());
    } else if (existing.status !== "expired") {
      throw new ServiceError(
        "MERGE_PROPOSAL_NOT_EXPIRED",
        `Only expired proposals can be renewed (current status: '${existing.status}').`,
        409
      );
    }

    const renewed = await this.createProposal({
      keyId: existing.keyId,
      sourceKeyId: existing.sourceKeyId,
      targetKeyId: existing.targetKeyId,
      conversionRatio: existing.conversionRatio,
      voteThreshold: existing.voteThreshold,
      affectedUsers: existing.affectedUsers,
      actor,
      proposalTimeoutMs: overrides?.proposalTimeoutMs,
      reviewDeadlineMs: overrides?.reviewDeadlineMs,
      renewedFromProposalId: existing.proposalId,
    });

    const nowIso = this.now().toISOString();
    await this.store.appendAudit({
      id: randomUUID(),
      proposalId: existing.proposalId,
      action: "renewed",
      actor,
      timestamp: nowIso,
      details: { newProposalId: renewed.proposalId, newId: renewed.id },
    });

    if (this.notify) {
      for (const userId of renewed.affectedUsers) {
        await this.notify({
          proposalId: renewed.proposalId,
          keyId: renewed.keyId,
          recipientUserId: userId,
          type: "KEY_MERGE_PROPOSAL_RENEWED",
          message: `Expired proposal ${existing.proposalId} was renewed as ${renewed.proposalId}.`,
          occurredAt: nowIso,
        });
      }
    }

    return renewed;
  }

  async getProposal(proposalId: string): Promise<ManagedKeyMergeProposal | null> {
    return this.store.getProposal(proposalId);
  }

  async getAuditHistory(proposalId?: string): Promise<KeyMergeAuditEntry[]> {
    return this.store.listAudit(proposalId);
  }
}
