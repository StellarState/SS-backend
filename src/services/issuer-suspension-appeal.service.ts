import { In, type DataSource, type EntityManager } from "typeorm";
import {
  IssuerSuspensionAppeal,
  OPEN_APPEAL_STATUSES,
  type SuspensionAppealStatus,
} from "../models/IssuerSuspensionAppeal.model";
import { User } from "../models/User.model";
import { UserAuditLog, type UserAuditAction } from "../models/UserAuditLog.model";
import { unmarkWalletSuspended } from "../middleware/suspended-wallet.middleware";
import { logger as defaultLogger, type AppLogger } from "../observability/logger";
import { NotificationType, UserType } from "../types/enums";
import { AppError } from "../utils/http-error";
import type { NotificationService } from "./notification.service";
import { requireReason } from "./dividend-cycle-freeze.service";
import type { AdminActor as Actor } from "./admin-user.service";

export type AppealDecision = "approved" | "rejected";

const ISSUER_TYPES = [UserType.SELLER, UserType.BOTH];

/**
 * Issue #891 — suspended issuers appeal; admins review and decide. The user
 * stays suspended until an appeal is approved, and each appeal moves through
 * its states with a guarded UPDATE so concurrent decisions yield one outcome.
 */
export class IssuerSuspensionAppealService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly notifications?: Pick<NotificationService, "createNotification">,
    private readonly log: AppLogger = defaultLogger
  ) {}

  async submit(userId: string, body: unknown): Promise<IssuerSuspensionAppeal> {
    const input = (body ?? {}) as { reason?: unknown; evidence?: unknown };
    const reason = requireReason(input.reason);
    const evidence = requireReason(input.evidence, "evidence");
    const appeal = await this.dataSource.transaction(async (m) => {
      const user = await m.findOneBy(User, { id: userId });
      if (!user || !ISSUER_TYPES.includes(user.userType)) {
        throw new AppError(403, "Only issuers can appeal a suspension.", "APPEAL_NOT_ELIGIBLE");
      }
      if (!user.isSuspended) {
        throw new AppError(409, "Account is not suspended.", "NOT_SUSPENDED");
      }
      if (await m.existsBy(IssuerSuspensionAppeal, { userId, status: In(OPEN_APPEAL_STATUSES) })) {
        throw new AppError(409, "An appeal is already open.", "APPEAL_ALREADY_OPEN");
      }
      const saved = await m.save(
        IssuerSuspensionAppeal,
        m.create(IssuerSuspensionAppeal, {
          userId,
          status: "pending",
          reason,
          evidence,
          reviewerUserId: null,
          decisionReason: null,
          decidedAt: null,
        })
      );
      await this.audit(m, saved, userId, "appeal_submitted", "suspended", "pending", reason);
      return saved;
    });
    await this.notify(appeal, "Suspension appeal received", "Your appeal is awaiting review.");
    return appeal;
  }

  async startReview(admin: Actor, id: string): Promise<IssuerSuspensionAppeal> {
    const appeal = await this.dataSource.transaction(async (m) => {
      const row = await this.transition(m, id, ["pending"], {
        status: "under_review",
        reviewerUserId: admin.id,
      });
      await this.audit(m, row, admin.id, "appeal_under_review", "pending", "under_review", null);
      return row;
    });
    await this.notify(
      appeal,
      "Suspension appeal under review",
      "An admin is reviewing your appeal."
    );
    return appeal;
  }

  async decide(
    admin: Actor,
    id: string,
    decision: unknown,
    rawReason: unknown
  ): Promise<IssuerSuspensionAppeal> {
    if (decision !== "approved" && decision !== "rejected") {
      throw new AppError(400, "decision must be 'approved' or 'rejected'.", "INVALID_DECISION");
    }
    const reason = requireReason(rawReason);
    const { appeal, wallet } = await this.dataSource.transaction(async (m) => {
      const row = await this.transition(m, id, OPEN_APPEAL_STATUSES, {
        status: decision,
        reviewerUserId: admin.id,
        decisionReason: reason,
        decidedAt: new Date(),
      });
      await this.audit(m, row, admin.id, `appeal_${decision}`, "open", decision, reason);
      let wallet: string | null = null;
      if (decision === "approved") {
        const user = await m.findOneByOrFail(User, { id: row.userId });
        wallet = user.stellarAddress;
        if (user.isSuspended) {
          user.isSuspended = false;
          user.suspendedAt = null;
          user.suspensionReason = null;
          await m.save(User, user);
          await this.audit(m, row, admin.id, "unsuspended", "suspended", "active", reason);
        }
      }
      return { appeal: row, wallet };
    });
    if (wallet) unmarkWalletSuspended(wallet);
    this.log.info("Suspension appeal decided.", {
      event: `appeal_${decision}`,
      appeal_id: appeal.id,
      user_id: appeal.userId,
      actor_user_id: admin.id,
      actor_wallet: admin.stellarAddress,
      reason,
    });
    await this.notify(
      appeal,
      `Suspension appeal ${decision}`,
      decision === "approved"
        ? "Your appeal was approved and your account is active again."
        : `Your appeal was rejected: ${reason}`
    );
    return appeal;
  }

  async list(status?: unknown): Promise<IssuerSuspensionAppeal[]> {
    const statuses: SuspensionAppealStatus[] = ["pending", "under_review", "approved", "rejected"];
    if (status !== undefined && !statuses.includes(status as SuspensionAppealStatus)) {
      throw new AppError(400, "Invalid status filter.", "INVALID_STATUS");
    }
    return this.dataSource.getRepository(IssuerSuspensionAppeal).find({
      where: status ? { status: status as SuspensionAppealStatus } : {},
      order: { createdAt: "ASC" },
      take: 100,
    });
  }

  /** The user's appeals and their full audit trail. */
  async history(userId: string) {
    const [appeals, audit] = await Promise.all([
      this.dataSource
        .getRepository(IssuerSuspensionAppeal)
        .find({ where: { userId }, order: { createdAt: "ASC" } }),
      this.dataSource.getRepository(UserAuditLog).find({
        where: {
          targetUserId: userId,
          action: In([
            "suspended",
            "unsuspended",
            "appeal_submitted",
            "appeal_under_review",
            "appeal_approved",
            "appeal_rejected",
          ]),
        },
        order: { createdAt: "ASC" },
      }),
    ]);
    return { appeals, audit };
  }

  /** Guarded state change: exactly one caller can move an appeal out of `from`. */
  private async transition(
    m: EntityManager,
    id: string,
    from: SuspensionAppealStatus[],
    changes: Partial<IssuerSuspensionAppeal>
  ): Promise<IssuerSuspensionAppeal> {
    const result = await m
      .createQueryBuilder()
      .update(IssuerSuspensionAppeal)
      .set(changes)
      .where("id = :id AND status IN (:...from)", { id, from })
      .execute();
    if (!result.affected) {
      const exists = await m.existsBy(IssuerSuspensionAppeal, { id });
      throw exists
        ? new AppError(409, "Appeal is not in a state that allows this.", "APPEAL_STATE_CONFLICT")
        : new AppError(404, "Appeal not found.", "APPEAL_NOT_FOUND");
    }
    return m.findOneByOrFail(IssuerSuspensionAppeal, { id });
  }

  private async audit(
    m: EntityManager,
    appeal: IssuerSuspensionAppeal,
    actorId: string,
    action: UserAuditAction,
    previous: string,
    next: string,
    reason: string | null
  ): Promise<void> {
    await m.save(
      UserAuditLog,
      m.create(UserAuditLog, {
        targetUserId: appeal.userId,
        actorUserId: actorId,
        action,
        previousValue: previous,
        newValue: next,
        reason: `appeal ${appeal.id}${reason ? `: ${reason}` : ""}`,
      })
    );
  }

  /** Lifecycle notifications are best-effort: the state change is already committed. */
  private async notify(appeal: IssuerSuspensionAppeal, title: string, message: string) {
    try {
      await this.notifications?.createNotification(
        appeal.userId,
        NotificationType.SYSTEM,
        title,
        message,
        { appealId: appeal.id, status: appeal.status },
        `suspension-appeal:${appeal.id}:${appeal.status}`
      );
    } catch (error) {
      this.log.warn("Suspension appeal notification failed.", {
        appeal_id: appeal.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
