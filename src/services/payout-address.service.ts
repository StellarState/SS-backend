import { StrKey } from "@stellar/stellar-sdk";
import { In, LessThanOrEqual, type DataSource, type EntityManager } from "typeorm";
import { PayoutAddress, type PayoutAddressStatus } from "../models/PayoutAddress.model";
import { UserAuditLog, type UserAuditAction } from "../models/UserAuditLog.model";
import { logger as defaultLogger, type AppLogger } from "../observability/logger";
import { UserType } from "../types/enums";
import { AppError } from "../utils/http-error";
import { lockPayoutScope } from "./payout-claims.service";

/** Issue #894 — payout address allowlist governance. */
export interface PayoutAddressPolicy {
  /** Distinct admin approvals a new address version needs. */
  requiredApprovals: number;
  /** How long a pending version can collect approvals before it expires. */
  pendingTtlMs: number;
  /** When true, dividend/royalty payouts require an approved address. */
  enforce: boolean;
}

export function getPayoutAddressPolicy(env: NodeJS.ProcessEnv = process.env): PayoutAddressPolicy {
  const requiredApprovals = Number(env.PAYOUT_ADDRESS_REQUIRED_APPROVALS ?? 2);
  const ttlHours = Number(env.PAYOUT_ADDRESS_PENDING_TTL_HOURS ?? 72);
  if (!Number.isSafeInteger(requiredApprovals) || requiredApprovals < 1) {
    throw new Error("PAYOUT_ADDRESS_REQUIRED_APPROVALS must be a positive integer.");
  }
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) {
    throw new Error("PAYOUT_ADDRESS_PENDING_TTL_HOURS must be a positive number.");
  }
  return {
    requiredApprovals,
    pendingTtlMs: ttlHours * 3_600_000,
    enforce: (env.PAYOUT_ADDRESS_ALLOWLIST_ENFORCED ?? "false").toLowerCase() === "true",
  };
}

export interface GovernanceActor {
  id: string;
  stellarAddress: string;
  userType: UserType;
}

const scope = (wallet: string) => `payout-address:${wallet}`;

export interface PayoutDestination {
  /** Account the payout is sent to. */
  address: string;
  payoutAddressId: string | null;
  payoutAddressVersion: number | null;
}

/**
 * Where a payout owed to `wallet` must go. With the allowlist enforced this is
 * the wallet's approved address version (409 PAYOUT_ADDRESS_NOT_APPROVED when
 * there is none), read under the same per-wallet lock that approve and revoke
 * take, so a concurrent revoke cannot interleave. Not enforced: the wallet
 * itself, with no lookup.
 */
export async function resolvePayoutDestination(
  m: EntityManager,
  wallet: string,
  enforce: boolean
): Promise<PayoutDestination> {
  if (!enforce) return { address: wallet, payoutAddressId: null, payoutAddressVersion: null };
  await lockPayoutScope(m, scope(wallet));
  const approved = await m.findOneBy(PayoutAddress, { ownerWallet: wallet, status: "approved" });
  if (!approved) {
    throw new AppError(
      409,
      "No approved payout address for this wallet",
      "PAYOUT_ADDRESS_NOT_APPROVED",
      { wallet }
    );
  }
  return {
    address: approved.address,
    payoutAddressId: approved.id,
    payoutAddressVersion: approved.version,
  };
}

export class PayoutAddressService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly policy: PayoutAddressPolicy,
    private readonly log: AppLogger = defaultLogger,
    private readonly now: () => Date = () => new Date()
  ) {}

  /** Issuers and investors propose a new payout address for their own wallet. */
  async request(owner: GovernanceActor, address: unknown): Promise<PayoutAddress> {
    if (owner.userType === UserType.ADMIN) {
      throw new AppError(403, "Only issuers and investors have payout addresses.", "FORBIDDEN");
    }
    if (typeof address !== "string" || !StrKey.isValidEd25519PublicKey(address)) {
      throw new AppError(400, "address must be a valid Stellar account.", "INVALID_ADDRESS");
    }
    return this.dataSource.transaction(async (m) => {
      await lockPayoutScope(m, scope(owner.stellarAddress));
      await this.expireStale(m, owner.stellarAddress);
      const versions = await m.find(PayoutAddress, {
        where: { ownerWallet: owner.stellarAddress },
        order: { version: "DESC" },
      });
      if (versions.some((v) => v.status === "pending")) {
        throw new AppError(
          409,
          "A payout address change is already pending.",
          "PAYOUT_ADDRESS_PENDING"
        );
      }
      if (versions.find((v) => v.status === "approved")?.address === address) {
        throw new AppError(409, "Address is already approved.", "PAYOUT_ADDRESS_UNCHANGED");
      }
      const row = await m.save(
        PayoutAddress,
        m.create(PayoutAddress, {
          ownerUserId: owner.id,
          ownerWallet: owner.stellarAddress,
          address,
          version: (versions[0]?.version ?? 0) + 1,
          status: "pending",
          requiredApprovals: this.policy.requiredApprovals,
          approvals: [],
          expiresAt: new Date(this.now().getTime() + this.policy.pendingTtlMs),
          approvedAt: null,
          revokedAt: null,
          statusReason: null,
        })
      );
      await this.audit(m, row, owner.id, "payout_address_requested", "none", "pending");
      return row;
    });
  }

  /**
   * Records one admin's approval. The version becomes approved when it reaches
   * its threshold; the previously approved version is revoked in the same
   * transaction. Concurrent approvals serialize on the owner's scope.
   */
  async approve(admin: GovernanceActor, id: string): Promise<PayoutAddress> {
    let expired = false;
    const row = await this.withLockedRow(id, async (m, row) => {
      if (row.ownerUserId === admin.id) {
        throw new AppError(403, "Owners cannot approve their own payout address.", "SELF_APPROVAL");
      }
      if (row.status === "pending" && row.expiresAt.getTime() <= this.now().getTime()) {
        await this.setStatus(m, row, admin.id, "expired", "approval window elapsed");
        expired = true;
        return row;
      }
      if (row.status !== "pending") {
        throw new AppError(409, `Payout address is ${row.status}.`, "PAYOUT_ADDRESS_NOT_PENDING");
      }
      if (row.approvals.includes(admin.id)) {
        throw new AppError(409, "Approval already recorded.", "DUPLICATE_APPROVAL");
      }
      row.approvals = [...row.approvals, admin.id];
      if (row.approvals.length < row.requiredApprovals) {
        await m.save(PayoutAddress, row);
        await this.audit(m, row, admin.id, "payout_address_approval", "pending", "pending");
        return row;
      }
      const current = await m.findOneBy(PayoutAddress, {
        ownerWallet: row.ownerWallet,
        status: "approved",
      });
      if (current)
        await this.setStatus(m, current, admin.id, "revoked", `rotated to v${row.version}`);
      row.status = "approved";
      row.approvedAt = this.now();
      await m.save(PayoutAddress, row);
      await this.audit(m, row, admin.id, "payout_address_approved", "pending", "approved");
      return row;
    });
    if (expired) {
      throw new AppError(409, "Payout address request has expired.", "PAYOUT_ADDRESS_EXPIRED");
    }
    this.log.info("Payout address governance change.", {
      event: row.status === "approved" ? "payout_address_approved" : "payout_address_approval",
      owner_wallet: row.ownerWallet,
      version: row.version,
      approvals: row.approvals.length,
      required: row.requiredApprovals,
      actor_user_id: admin.id,
    });
    return row;
  }

  async revoke(admin: GovernanceActor, id: string, reason: string): Promise<PayoutAddress> {
    return this.withLockedRow(id, async (m, row) => {
      if (row.status !== "pending" && row.status !== "approved") {
        throw new AppError(409, `Payout address is ${row.status}.`, "PAYOUT_ADDRESS_NOT_ACTIVE");
      }
      await this.setStatus(m, row, admin.id, "revoked", reason);
      return row;
    });
  }

  async list(ownerWallet: string): Promise<PayoutAddress[]> {
    return this.dataSource.getRepository(PayoutAddress).find({
      where: { ownerWallet },
      order: { version: "DESC" },
    });
  }

  private async withLockedRow<T>(
    id: string,
    work: (m: EntityManager, row: PayoutAddress) => Promise<T>
  ): Promise<T> {
    const found = await this.dataSource.getRepository(PayoutAddress).findOneBy({ id });
    if (!found) throw new AppError(404, "Payout address not found.", "PAYOUT_ADDRESS_NOT_FOUND");
    return this.dataSource.transaction(async (m) => {
      await lockPayoutScope(m, scope(found.ownerWallet));
      const row = await m.findOneByOrFail(PayoutAddress, { id });
      return work(m, row);
    });
  }

  private async expireStale(m: EntityManager, ownerWallet: string): Promise<void> {
    const stale = await m.findBy(PayoutAddress, {
      ownerWallet,
      status: "pending",
      expiresAt: LessThanOrEqual(this.now()),
    });
    for (const row of stale) {
      await this.setStatus(m, row, row.ownerUserId, "expired", "approval window elapsed");
    }
  }

  private async setStatus(
    m: EntityManager,
    row: PayoutAddress,
    actorId: string,
    status: Extract<PayoutAddressStatus, "revoked" | "expired">,
    reason: string
  ): Promise<void> {
    const previous = row.status;
    row.status = status;
    row.statusReason = reason;
    if (status === "revoked") row.revokedAt = this.now();
    await m.save(PayoutAddress, row);
    await this.audit(m, row, actorId, `payout_address_${status}`, previous, status, reason);
  }

  private async audit(
    m: EntityManager,
    row: PayoutAddress,
    actorId: string,
    action: UserAuditAction,
    previous: string,
    next: string,
    reason?: string
  ): Promise<void> {
    await m.save(
      UserAuditLog,
      m.create(UserAuditLog, {
        targetUserId: row.ownerUserId,
        actorUserId: actorId,
        action,
        previousValue: previous,
        newValue: next,
        reason: `v${row.version} ${row.address}${reason ? `: ${reason}` : ""}`,
      })
    );
  }
}

/** Audit trail of payout address changes for one owner. */
export async function payoutAddressHistory(dataSource: DataSource, ownerUserId: string) {
  return dataSource.getRepository(UserAuditLog).find({
    where: {
      targetUserId: ownerUserId,
      action: In([
        "payout_address_requested",
        "payout_address_approval",
        "payout_address_approved",
        "payout_address_revoked",
        "payout_address_expired",
      ]),
    },
    order: { createdAt: "ASC" },
  });
}
