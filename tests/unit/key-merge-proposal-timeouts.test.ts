import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  FileKeyMergeTimeoutStore,
  InMemoryKeyMergeTimeoutStore,
  KeyMergeProposalTimeoutService,
  type KeyMergeTimeoutNotification,
} from "../../src/services/key-merge-proposal-timeout.service";
import {
  KeyMergeProposalService,
  type KeyMergeProposalRepositoryContract,
} from "../../src/services/key-merge-proposal.service";
import type { KeyMergeProposal } from "../../src/models/KeyMergeProposal.model";
import type { AppLogger } from "../../src/observability/logger";

const silentLogger: AppLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  child: () => silentLogger,
};

describe("Key merge proposal timeout handling (#903)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("expires pending proposals atomically at deadline, notifies affected users once, and retains audit history", async () => {
    let currentTime = new Date("2026-06-01T00:00:00.000Z");
    const notifications: KeyMergeTimeoutNotification[] = [];
    const store = new InMemoryKeyMergeTimeoutStore();

    const service = new KeyMergeProposalTimeoutService({
      store,
      config: {
        reviewDeadlineMs: 60 * 60 * 1000, // 1 hour
        proposalTimeoutMs: 24 * 60 * 60 * 1000, // 24 hours
      },
      notify: (n) => {
        notifications.push(n);
      },
      logger: silentLogger,
      now: () => currentTime,
    });

    const created = await service.createProposal({
      proposalId: "prop-1",
      keyId: "key-alpha",
      sourceKeyId: "key-old",
      targetKeyId: "key-alpha",
      conversionRatio: "1.5000000",
      voteThreshold: "66.67",
      affectedUsers: ["creator-1", "holder-1", "holder-2", "holder-1"], // duplicates deduped
      actor: "creator-1",
    });

    expect(created.status).toBe("pending");
    expect(created.reviewDeadline).toBe("2026-06-01T01:00:00.000Z");
    expect(created.votingDeadline).toBe("2026-06-02T00:00:00.000Z");

    // Before deadline: sweep expires nothing
    currentTime = new Date("2026-06-01T00:30:00.000Z");
    const early = await service.expireDueProposals();
    expect(early.expiredProposalIds).toEqual([]);
    expect(early.notificationsSent).toBe(0);

    // Past review deadline: concurrent sweeps only expire and notify once
    currentTime = new Date("2026-06-01T01:00:01.000Z");
    const [sweepA, sweepB] = await Promise.all([
      service.expireDueProposals("worker-a"),
      service.expireDueProposals("worker-b"),
    ]);

    const totalExpired = [...sweepA.expiredProposalIds, ...sweepB.expiredProposalIds];
    expect(totalExpired).toEqual(["prop-1"]);
    expect(sweepA.notificationsSent + sweepB.notificationsSent).toBe(3);
    expect(notifications).toHaveLength(3);
    expect(notifications.map((n) => n.recipientUserId).sort()).toEqual([
      "creator-1",
      "holder-1",
      "holder-2",
    ]);

    const expired = await service.getProposal("prop-1");
    expect(expired?.status).toBe("expired");
    expect(expired?.expiredAt).toBe("2026-06-01T01:00:01.000Z");

    const audit = await service.getAuditHistory("prop-1");
    expect(audit.map((a) => a.action)).toEqual(["created", "expired"]);
  });

  it("prevents expired proposals from executing both in timeout service and event projection service", async () => {
    let currentTime = new Date("2026-06-01T00:00:00.000Z");
    const service = new KeyMergeProposalTimeoutService({
      config: { reviewDeadlineMs: 1000, proposalTimeoutMs: 5000 },
      logger: silentLogger,
      now: () => currentTime,
    });

    await service.createProposal({
      proposalId: "prop-exec-block",
      keyId: "key-1",
      conversionRatio: "1.0",
      voteThreshold: "50",
      affectedUsers: ["u1"],
      actor: "u1",
    });

    // Advance past deadline without running sweep first -> executeProposal still fails closed!
    currentTime = new Date("2026-06-01T00:00:02.000Z");
    await expect(service.executeProposal("prop-exec-block", "executor-1")).rejects.toThrow(
      /expired and cannot be executed/
    );

    const afterAttempt = await service.getProposal("prop-exec-block");
    expect(afterAttempt?.status).toBe("expired");
    expect(afterAttempt?.executedAt).toBeNull();

    const audit = await service.getAuditHistory("prop-exec-block");
    expect(audit.map((a) => a.action)).toEqual(["created", "expired", "execution_blocked"]);

    // KeyMergeProposalService also ignores execution events for expired proposals
    const recordExecution = jest.fn();
    const repo = {
      findByProposalId: jest.fn().mockResolvedValue({
        id: "uuid-1",
        proposalId: "prop-exec-block",
        status: "expired",
      } as Partial<KeyMergeProposal>),
      recordExecution,
    } as unknown as KeyMergeProposalRepositoryContract;

    const projectionService = new KeyMergeProposalService({
      keyMergeProposalRepository: repo,
    });

    await projectionService.handle({
      topic: "merge_executed",
      contractId: "C123",
      ledger: 100,
      txHash: "tx-stale",
      timestamp: currentTime.toISOString(),
      topics: ["merge_executed", "prop-exec-block"],
      value: { proposal_id: "prop-exec-block" },
    } as unknown as Parameters<KeyMergeProposalService["handle"]>[0]);

    expect(recordExecution).not.toHaveBeenCalled();
  });

  it("renewal creates a brand-new proposal identity and preserves the expired proposal in audit history", async () => {
    let currentTime = new Date("2026-06-01T00:00:00.000Z");
    const notifications: KeyMergeTimeoutNotification[] = [];

    const service = new KeyMergeProposalTimeoutService({
      config: { reviewDeadlineMs: 1000, proposalTimeoutMs: 5000 },
      notify: (n) => {
        notifications.push(n);
      },
      logger: silentLogger,
      now: () => currentTime,
    });

    const original = await service.createProposal({
      proposalId: "prop-orig",
      keyId: "key-1",
      sourceKeyId: "src-1",
      targetKeyId: "tgt-1",
      conversionRatio: "2.0",
      voteThreshold: "60",
      affectedUsers: ["creator-1", "holder-1"],
      actor: "creator-1",
    });

    // Cannot renew while still pending and unexpired
    await expect(service.renewProposal("prop-orig", "creator-1")).rejects.toThrow(
      /Only expired proposals can be renewed/
    );

    // Expire and renew
    currentTime = new Date("2026-06-01T00:00:03.000Z");
    await service.expireDueProposals();

    currentTime = new Date("2026-06-01T00:01:00.000Z");
    const renewed = await service.renewProposal("prop-orig", "creator-1");

    expect(renewed.id).not.toBe(original.id);
    expect(renewed.proposalId).not.toBe(original.proposalId);
    expect(renewed.renewedFromProposalId).toBe(original.proposalId);
    expect(renewed.status).toBe("pending");
    expect(renewed.conversionRatio).toBe("2.0");

    // Original stays expired forever
    const originalAfter = await service.getProposal("prop-orig");
    expect(originalAfter?.status).toBe("expired");

    // Renewed proposal can execute before its fresh deadline
    const executed = await service.executeProposal(renewed.proposalId, "creator-1");
    expect(executed.status).toBe("executed");

    // Notifications sent for both expiration and renewal
    expect(notifications.some((n) => n.type === "KEY_MERGE_PROPOSAL_EXPIRED")).toBe(true);
    expect(notifications.some((n) => n.type === "KEY_MERGE_PROPOSAL_RENEWED")).toBe(true);
  });

  it("persists deadlines, expirations, and audit history across worker restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ss-merge-timeout-"));
    const stateFile = join(dir, "merge-timeouts.json");

    try {
      const store1 = new FileKeyMergeTimeoutStore(stateFile);
      const t0 = new Date("2026-06-01T10:00:00.000Z");
      const worker1 = new KeyMergeProposalTimeoutService({
        store: store1,
        config: { reviewDeadlineMs: 10_000, proposalTimeoutMs: 60_000 },
        logger: silentLogger,
        now: () => t0,
      });

      await worker1.createProposal({
        proposalId: "prop-restart-1",
        keyId: "key-restart",
        conversionRatio: "1.25",
        voteThreshold: "51",
        affectedUsers: ["user-a"],
        actor: "user-a",
      });

      // Simulate process restart with a brand-new store & service instance at t0 + 15s
      const notificationsAfterRestart: KeyMergeTimeoutNotification[] = [];
      const store2 = new FileKeyMergeTimeoutStore(stateFile);
      const t1 = new Date("2026-06-01T10:00:15.000Z");
      const worker2 = new KeyMergeProposalTimeoutService({
        store: store2,
        config: { reviewDeadlineMs: 10_000, proposalTimeoutMs: 60_000 },
        notify: (n) => {
          notificationsAfterRestart.push(n);
        },
        logger: silentLogger,
        now: () => t1,
      });

      const sweep = await worker2.expireDueProposals("restarted-worker");
      expect(sweep.expiredProposalIds).toEqual(["prop-restart-1"]);
      expect(notificationsAfterRestart).toHaveLength(1);

      // A third restarted instance still sees it expired and blocks execution
      const store3 = new FileKeyMergeTimeoutStore(stateFile);
      const worker3 = new KeyMergeProposalTimeoutService({
        store: store3,
        logger: silentLogger,
        now: () => new Date("2026-06-01T10:01:00.000Z"),
      });

      await expect(worker3.executeProposal("prop-restart-1", "user-a")).rejects.toThrow(/expired/);
      const audit = await worker3.getAuditHistory("prop-restart-1");
      expect(audit.map((e) => e.action)).toEqual(["created", "expired", "execution_blocked"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
