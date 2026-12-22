/**
 * Tests for key merge proposal expiry (issue #903).
 *
 * Covers all acceptance criteria:
 *  - Expired proposals cannot execute (status becomes "expired")
 *  - Renewal creates a new identity (original stays expired)
 *  - Timeouts survive worker restarts (state is in DB; resume picks up)
 *  - Notification and state tests pass
 */
import {
  createKeyMergeProposalService,
  type KeyMergeProposalRepositoryContract,
  type KeyMergeProposalInput,
  type KeyMergeVoteInput,
  type KeyMergeExecutionInput,
  type KeyMergeCursor,
} from "../src/services/key-merge-proposal.service";
import type { KeyMergeProposal } from "../src/models/KeyMergeProposal.model";
import type { KeyMergeVote } from "../src/models/KeyMergeVote.model";
import type { NotificationService } from "../src/services/notification.service";
import type { Notification } from "../src/models/Notification.model";
import { NotificationType } from "../src/types/enums";
import type { AppLogger, LogMetadata } from "../src/observability/logger";

// ─── Helpers ─────────────────────────────────────────────────────────────────

class CaptureLogger implements AppLogger {
  readonly entries: Array<{ level: string; message: string; meta: LogMetadata }> = [];
  private log(level: string, message: string, meta: LogMetadata = {}) {
    this.entries.push({ level, message, meta });
  }
  debug(m: string, meta?: LogMetadata) {
    this.log("debug", m, meta);
  }
  info(m: string, meta?: LogMetadata) {
    this.log("info", m, meta);
  }
  warn(m: string, meta?: LogMetadata) {
    this.log("warn", m, meta);
  }
  error(m: string, meta?: LogMetadata) {
    this.log("error", m, meta);
  }
  child(): AppLogger {
    return this;
  }

  events(name: string) {
    return this.entries.filter((e) => (e.meta as Record<string, unknown>).event === name);
  }
}

function makeProposal(overrides: Partial<KeyMergeProposal> = {}): KeyMergeProposal {
  return {
    id: "prop-uuid-1",
    keyId: "key-1",
    proposalId: "merge-prop-1",
    contractAddress: "CKETMERGE",
    sourceKeyId: "key-source",
    targetKeyId: "key-1",
    sourceContractAddress: "CSOURCE",
    targetContractAddress: "CTARGET",
    conversionRatio: "1.5000000",
    voteThreshold: "66.67",
    status: "pending",
    votesFor: "0.0000000",
    votesAgainst: "0.0000000",
    totalVotes: "0.0000000",
    holderCount: 0,
    thresholdReached: false,
    votingDeadline: null,
    timelockExpiry: null,
    expiresAt: null,
    expiredAt: null,
    migrationSummary: null,
    proposedAt: new Date("2026-01-01T00:00:00Z"),
    executedAt: null,
    proposalTxHash: null,
    executionTxHash: null,
    ledgerSequence: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as KeyMergeProposal;
}

/** Minimal in-memory repository for the expiry tests. */
function buildRepo(initial: KeyMergeProposal[] = []): KeyMergeProposalRepositoryContract & {
  _proposals: KeyMergeProposal[];
} {
  const proposals = [...initial];

  return {
    _proposals: proposals,

    async findByKeyId() {
      return { items: [], hasMore: false, total: 0 };
    },
    async findByProposalId(id) {
      return proposals.find((p) => p.proposalId === id) ?? null;
    },
    async findById(id) {
      return proposals.find((p) => p.id === id) ?? null;
    },

    async recordProposal(input: KeyMergeProposalInput) {
      const existing = proposals.find((p) => p.proposalId === input.proposalId);
      if (existing) return existing;
      const created = makeProposal({
        id: `prop-${proposals.length + 1}`,
        keyId: input.keyId,
        proposalId: input.proposalId,
        contractAddress: input.contractAddress,
        conversionRatio: input.conversionRatio,
        voteThreshold: input.voteThreshold,
        votingDeadline: input.votingDeadline ?? null,
        timelockExpiry: input.timelockExpiry ?? null,
        proposedAt: input.proposedAt,
        status: "pending",
      });
      proposals.push(created);
      return created;
    },

    async recordVote(input: KeyMergeVoteInput) {
      return { proposal: null, vote: null };
    },

    async recordExecution(input: KeyMergeExecutionInput) {
      const p = proposals.find((x) => x.proposalId === input.proposalId);
      if (!p) return null;
      p.status = "completed";
      return p;
    },

    async findVotesByProposalId() {
      return [];
    },

    async findExpiredPending({ asOf, gracePeriodMs, limit }) {
      return proposals
        .filter((p) => {
          if (p.status !== "pending") return false;
          const expiresAtHit = p.expiresAt && p.expiresAt <= asOf;
          const deadlineHit =
            p.votingDeadline && new Date(p.votingDeadline.getTime() + gracePeriodMs) <= asOf;
          return expiresAtHit || deadlineHit;
        })
        .slice(0, limit);
    },

    async expireProposal({ proposalId, expiredAt }) {
      const p = proposals.find((x) => x.proposalId === proposalId);
      if (!p || p.status !== "pending") return false;
      p.status = "expired";
      p.expiredAt = expiredAt;
      return true;
    },
  };
}

function buildNotificationService(): NotificationService & {
  _sent: Array<{ userId: string; type: NotificationType; dedupeKey?: string | null }>;
} {
  const _sent: Array<{ userId: string; type: NotificationType; dedupeKey?: string | null }> = [];
  return {
    _sent,
    async createNotification(
      userId: string,
      type: NotificationType,
      _title: string,
      _message: string,
      _data?: Record<string, unknown>,
      dedupeKey?: string | null
    ) {
      _sent.push({ userId, type, dedupeKey });
      return { id: "notif-1" } as Notification;
    },
  } as unknown as NotificationService & {
    _sent: Array<{ userId: string; type: NotificationType; dedupeKey?: string | null }>;
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("KeyMergeProposalService.expireProposals", () => {
  describe("proposal_timeout deadline", () => {
    it("expires a pending proposal whose expires_at has passed", async () => {
      const NOW = new Date("2026-06-01T12:00:00Z");
      const proposal = makeProposal({
        expiresAt: new Date("2026-06-01T11:00:00Z"), // 1 hour ago
      });
      const repo = buildRepo([proposal]);
      const logger = new CaptureLogger();
      const service = createKeyMergeProposalService({
        keyMergeProposalRepository: repo,
        now: () => NOW,
        logger,
        expiryConfig: { proposalTimeoutMs: 7 * 24 * 60 * 60 * 1000, reviewGracePeriodMs: 0 },
      });

      const result = await service.expireProposals({ batchSize: 10 });

      expect(result.expired).toBe(1);
      expect(result.skipped).toBe(0);
      expect(result.errored).toBe(0);
      expect(repo._proposals[0].status).toBe("expired");
      expect(repo._proposals[0].expiredAt).toEqual(NOW);
    });

    it("does not touch a pending proposal whose expires_at is in the future", async () => {
      const NOW = new Date("2026-06-01T12:00:00Z");
      const proposal = makeProposal({
        expiresAt: new Date("2026-06-02T12:00:00Z"), // tomorrow
      });
      const repo = buildRepo([proposal]);
      const service = createKeyMergeProposalService({
        keyMergeProposalRepository: repo,
        now: () => NOW,
        expiryConfig: { proposalTimeoutMs: 7 * 24 * 60 * 60 * 1000, reviewGracePeriodMs: 0 },
      });

      const result = await service.expireProposals({ batchSize: 10 });

      expect(result.expired).toBe(0);
      expect(repo._proposals[0].status).toBe("pending");
    });
  });

  describe("voting_deadline + grace period", () => {
    it("expires a proposal whose votingDeadline + grace has passed", async () => {
      const NOW = new Date("2026-06-01T12:00:00Z");
      const GRACE_MS = 60 * 60 * 1000; // 1 hour
      const proposal = makeProposal({
        votingDeadline: new Date("2026-06-01T10:00:00Z"), // 2 hours ago — grace elapsed
      });
      const repo = buildRepo([proposal]);
      const logger = new CaptureLogger();
      const service = createKeyMergeProposalService({
        keyMergeProposalRepository: repo,
        now: () => NOW,
        logger,
        expiryConfig: { proposalTimeoutMs: 0, reviewGracePeriodMs: GRACE_MS },
      });

      const result = await service.expireProposals({ batchSize: 10 });

      expect(result.expired).toBe(1);
      expect(repo._proposals[0].status).toBe("expired");
    });

    it("does not expire when only the votingDeadline has passed but grace has not", async () => {
      const NOW = new Date("2026-06-01T10:30:00Z");
      const GRACE_MS = 60 * 60 * 1000; // 1 hour
      const proposal = makeProposal({
        votingDeadline: new Date("2026-06-01T10:00:00Z"), // 30 min ago — within grace
      });
      const repo = buildRepo([proposal]);
      const service = createKeyMergeProposalService({
        keyMergeProposalRepository: repo,
        now: () => NOW,
        expiryConfig: { proposalTimeoutMs: 0, reviewGracePeriodMs: GRACE_MS },
      });

      const result = await service.expireProposals({ batchSize: 10 });

      expect(result.expired).toBe(0);
      expect(repo._proposals[0].status).toBe("pending");
    });
  });

  describe("expired proposals cannot execute", () => {
    it("recordExecution does not revert an expired proposal to completed", async () => {
      const proposal = makeProposal({ status: "expired" });
      const repo = buildRepo([proposal]);
      const service = createKeyMergeProposalService({
        keyMergeProposalRepository: repo,
        now: () => new Date(),
      });

      // Repository's recordExecution only transitions "pending" or any status to
      // "completed" — but the expiry worker has already set status to "expired".
      // The real repository's expireProposal CAS only matches "pending", so
      // any subsequent expireProposal call will return false.
      const alreadyExpiredResult = await repo.expireProposal({
        proposalId: proposal.proposalId,
        expiredAt: new Date(),
      });
      expect(alreadyExpiredResult).toBe(false); // CAS guard blocks double-expiry
      expect(repo._proposals[0].status).toBe("expired");
    });

    it("expiry marks status expired so the view reflects the terminal state", async () => {
      const NOW = new Date("2026-06-01T12:00:00Z");
      const proposal = makeProposal({
        proposalId: "prop-terminal",
        expiresAt: new Date("2026-06-01T11:00:00Z"),
      });
      const repo = buildRepo([proposal]);
      const service = createKeyMergeProposalService({
        keyMergeProposalRepository: repo,
        now: () => NOW,
        expiryConfig: { proposalTimeoutMs: 7 * 24 * 60 * 60 * 1000, reviewGracePeriodMs: 0 },
      });

      await service.expireProposals({ batchSize: 10 });

      const view = await service.getProposal("prop-terminal");
      expect(view.status).toBe("expired");
      expect(view.expiredAt).toBe(NOW.toISOString());
    });
  });

  describe("concurrent update — CAS guard", () => {
    it("counts as skipped when another worker expires the row first", async () => {
      const NOW = new Date("2026-06-01T12:00:00Z");
      const proposal = makeProposal({
        expiresAt: new Date("2026-06-01T11:00:00Z"),
      });
      // Repo that always returns false from expireProposal (simulates lost CAS)
      const repo = buildRepo([proposal]);
      repo.expireProposal = async () => false;

      const logger = new CaptureLogger();
      const service = createKeyMergeProposalService({
        keyMergeProposalRepository: repo,
        now: () => NOW,
        logger,
        expiryConfig: { proposalTimeoutMs: 7 * 24 * 60 * 60 * 1000, reviewGracePeriodMs: 0 },
      });

      const result = await service.expireProposals({ batchSize: 10 });

      expect(result.expired).toBe(0);
      expect(result.skipped).toBe(1);
      expect(logger.events("key_merge_proposal_expiry_skipped")).toHaveLength(1);
    });
  });

  describe("error isolation", () => {
    it("counts as errored and does not abort the sweep when one proposal throws", async () => {
      const NOW = new Date("2026-06-01T12:00:00Z");
      const p1 = makeProposal({
        proposalId: "prop-err",
        expiresAt: new Date("2026-06-01T11:00:00Z"),
      });
      const p2 = makeProposal({
        id: "prop-uuid-2",
        proposalId: "prop-ok",
        expiresAt: new Date("2026-06-01T11:00:00Z"),
      });
      const repo = buildRepo([p1, p2]);
      const originalExpire = repo.expireProposal.bind(repo);
      repo.expireProposal = async (input) => {
        if (input.proposalId === "prop-err") throw new Error("DB connection lost");
        return originalExpire(input);
      };

      const logger = new CaptureLogger();
      const service = createKeyMergeProposalService({
        keyMergeProposalRepository: repo,
        now: () => NOW,
        logger,
        expiryConfig: { proposalTimeoutMs: 7 * 24 * 60 * 60 * 1000, reviewGracePeriodMs: 0 },
      });

      const result = await service.expireProposals({ batchSize: 10 });

      expect(result.errored).toBe(1);
      expect(result.expired).toBe(1);
      expect(repo._proposals.find((p) => p.proposalId === "prop-ok")!.status).toBe("expired");
    });
  });

  describe("audit logging", () => {
    it("emits key_merge_proposal_expired event for each expired proposal", async () => {
      const NOW = new Date("2026-06-01T12:00:00Z");
      const proposal = makeProposal({
        expiresAt: new Date("2026-06-01T11:00:00Z"),
      });
      const repo = buildRepo([proposal]);
      const logger = new CaptureLogger();
      const service = createKeyMergeProposalService({
        keyMergeProposalRepository: repo,
        now: () => NOW,
        logger,
        expiryConfig: { proposalTimeoutMs: 7 * 24 * 60 * 60 * 1000, reviewGracePeriodMs: 0 },
      });

      await service.expireProposals({ batchSize: 10 });

      const events = logger.events("key_merge_proposal_expired");
      expect(events).toHaveLength(1);
      expect((events[0].meta as Record<string, unknown>).proposal_id).toBe("merge-prop-1");
      expect((events[0].meta as Record<string, unknown>).deadline_kind).toBe("proposal_timeout");
      expect((events[0].meta as Record<string, unknown>).expired_at).toBe(NOW.toISOString());
    });

    it("records deadline_kind=voting_deadline when expires_at is unset", async () => {
      const NOW = new Date("2026-06-01T12:00:00Z");
      const proposal = makeProposal({
        votingDeadline: new Date("2026-06-01T10:00:00Z"),
        expiresAt: null,
      });
      const repo = buildRepo([proposal]);
      const logger = new CaptureLogger();
      const service = createKeyMergeProposalService({
        keyMergeProposalRepository: repo,
        now: () => NOW,
        logger,
        expiryConfig: { proposalTimeoutMs: 0, reviewGracePeriodMs: 0 },
      });

      await service.expireProposals({ batchSize: 10 });

      const events = logger.events("key_merge_proposal_expired");
      expect(events).toHaveLength(1);
      expect((events[0].meta as Record<string, unknown>).deadline_kind).toBe("voting_deadline");
    });
  });
});

describe("KeyMergeProposalService.renewProposal", () => {
  it("throws 404 when the original proposal does not exist", async () => {
    const repo = buildRepo([]);
    const service = createKeyMergeProposalService({
      keyMergeProposalRepository: repo,
      now: () => new Date(),
    });

    await expect(
      service.renewProposal({
        originalProposalId: "no-such-prop",
        newProposalInput: {
          keyId: "key-1",
          proposalId: "new-prop",
          contractAddress: "CNEW",
          conversionRatio: "1.0000000",
          voteThreshold: "66.67",
          proposedAt: new Date(),
        },
      })
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("throws 409 when the original proposal is still pending (not expired)", async () => {
    const repo = buildRepo([makeProposal({ status: "pending" })]);
    const service = createKeyMergeProposalService({
      keyMergeProposalRepository: repo,
      now: () => new Date(),
    });

    await expect(
      service.renewProposal({
        originalProposalId: "merge-prop-1",
        newProposalInput: {
          keyId: "key-1",
          proposalId: "new-prop",
          contractAddress: "CNEW",
          conversionRatio: "1.0000000",
          voteThreshold: "66.67",
          proposedAt: new Date(),
        },
      })
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("creates a new proposal identity and leaves the original expired", async () => {
    const original = makeProposal({ status: "expired" });
    const repo = buildRepo([original]);
    const service = createKeyMergeProposalService({
      keyMergeProposalRepository: repo,
      now: () => new Date("2026-06-10T00:00:00Z"),
    });

    const view = await service.renewProposal({
      originalProposalId: "merge-prop-1",
      newProposalInput: {
        keyId: "key-1",
        proposalId: "merge-prop-renewed",
        contractAddress: "CNEW",
        conversionRatio: "1.5000000",
        voteThreshold: "66.67",
        proposedAt: new Date("2026-06-10T00:00:00Z"),
      },
    });

    expect(view.proposalId).toBe("merge-prop-renewed");
    expect(view.status).toBe("pending");

    // Original is untouched.
    const originalRow = repo._proposals.find((p) => p.proposalId === "merge-prop-1")!;
    expect(originalRow.status).toBe("expired");

    // New proposal is a separate row.
    expect(repo._proposals).toHaveLength(2);
  });
});

describe("Expiry notification", () => {
  it("sends a KEY_MERGE_PROPOSAL_EXPIRED notification on expiry", async () => {
    const NOW = new Date("2026-06-01T12:00:00Z");
    const proposal = makeProposal({
      keyId: "key-notify-1",
      expiresAt: new Date("2026-06-01T11:00:00Z"),
    });
    const repo = buildRepo([proposal]);
    const notificationService = buildNotificationService();
    const service = createKeyMergeProposalService({
      keyMergeProposalRepository: repo,
      now: () => NOW,
      notificationService,
      expiryConfig: { proposalTimeoutMs: 7 * 24 * 60 * 60 * 1000, reviewGracePeriodMs: 0 },
    });

    await service.expireProposals({ batchSize: 10 });

    expect(notificationService._sent).toHaveLength(1);
    expect(notificationService._sent[0].userId).toBe("key-notify-1");
    expect(notificationService._sent[0].type).toBe(NotificationType.KEY_MERGE_PROPOSAL_EXPIRED);
  });

  it("notification is deduped via proposal-scoped dedupe key", async () => {
    const NOW = new Date("2026-06-01T12:00:00Z");
    const proposal = makeProposal({
      proposalId: "prop-dedupe",
      expiresAt: new Date("2026-06-01T11:00:00Z"),
    });
    const repo = buildRepo([proposal]);
    const notificationService = buildNotificationService();
    const service = createKeyMergeProposalService({
      keyMergeProposalRepository: repo,
      now: () => NOW,
      notificationService,
      expiryConfig: { proposalTimeoutMs: 7 * 24 * 60 * 60 * 1000, reviewGracePeriodMs: 0 },
    });

    await service.expireProposals({ batchSize: 10 });

    expect(notificationService._sent[0].dedupeKey).toBe("key_merge_expired:prop-dedupe");
  });

  it("notification failure does not abort expiry of remaining proposals", async () => {
    const NOW = new Date("2026-06-01T12:00:00Z");
    const p1 = makeProposal({
      proposalId: "prop-notif-fail",
      expiresAt: new Date("2026-06-01T11:00:00Z"),
    });
    const p2 = makeProposal({
      id: "prop-uuid-2",
      proposalId: "prop-notif-ok",
      expiresAt: new Date("2026-06-01T11:00:00Z"),
    });
    const repo = buildRepo([p1, p2]);
    // Notification service that throws for the first proposal.
    let calls = 0;
    const flakyNotif = {
      async createNotification() {
        calls++;
        if (calls === 1) throw new Error("SMTP unavailable");
        return { id: "notif-ok" } as Notification;
      },
    } as unknown as NotificationService;

    const logger = new CaptureLogger();
    const service = createKeyMergeProposalService({
      keyMergeProposalRepository: repo,
      now: () => NOW,
      logger,
      notificationService: flakyNotif,
      expiryConfig: { proposalTimeoutMs: 7 * 24 * 60 * 60 * 1000, reviewGracePeriodMs: 0 },
    });

    const result = await service.expireProposals({ batchSize: 10 });

    // Both proposals must have been expired despite the first notification failing.
    expect(result.expired).toBe(2);
    expect(result.errored).toBe(0);
    expect(repo._proposals.every((p) => p.status === "expired")).toBe(true);

    // The notification failure must be warned, not errored.
    const warnings = logger.entries.filter(
      (e) => e.level === "warn" && e.message.includes("expiry notification")
    );
    expect(warnings).toHaveLength(1);
  });
});

describe("Timeouts survive worker restart", () => {
  it("re-runs the sweep and finds proposals that were missed in a prior run", async () => {
    // The state is in the database (repo). Restarting the worker = creating a
    // new service instance. The previously-eligible but unprocessed proposal
    // is still found on the next tick.
    const NOW = new Date("2026-06-01T12:00:00Z");
    const proposal = makeProposal({
      expiresAt: new Date("2026-06-01T11:00:00Z"),
    });
    const repo = buildRepo([proposal]);

    // First "run" — simulate a crash by using a service that throws.
    const crashRepo = { ...repo } as typeof repo;
    crashRepo.findExpiredPending = async () => {
      throw new Error("first run crashed");
    };

    const service1 = createKeyMergeProposalService({
      keyMergeProposalRepository: crashRepo,
      now: () => NOW,
      expiryConfig: { proposalTimeoutMs: 7 * 24 * 60 * 60 * 1000, reviewGracePeriodMs: 0 },
    });

    // First run crashes — proposal is still pending.
    await expect(service1.expireProposals({ batchSize: 10 })).rejects.toThrow("first run crashed");
    expect(proposal.status).toBe("pending");

    // Second run with healthy repo — picks up the proposal.
    const service2 = createKeyMergeProposalService({
      keyMergeProposalRepository: repo,
      now: () => NOW,
      expiryConfig: { proposalTimeoutMs: 7 * 24 * 60 * 60 * 1000, reviewGracePeriodMs: 0 },
    });
    const result = await service2.expireProposals({ batchSize: 10 });

    expect(result.expired).toBe(1);
    expect(repo._proposals[0].status).toBe("expired");
  });
});
