import type { DataSource, EntityManager } from "typeorm";
import {
  DividendCycleFreeze,
  type DividendCycleFreezeAction,
} from "../models/DividendCycleFreeze.model";
import { DividendSnapshot } from "../models/DividendSnapshot.model";
import { logger as defaultLogger, type AppLogger } from "../observability/logger";
import { AppError } from "../utils/http-error";
import { lockPayoutScope } from "./payout-claims.service";
import type { AdminActor } from "./admin-user.service";

export const MAX_GOVERNANCE_REASON_LENGTH = 2000;

export function requireReason(reason: unknown, field = "reason"): string {
  const value = typeof reason === "string" ? reason.trim() : "";
  if (!value || value.length > MAX_GOVERNANCE_REASON_LENGTH) {
    throw new AppError(
      400,
      `${field} is required (max ${MAX_GOVERNANCE_REASON_LENGTH} characters).`,
      "REASON_REQUIRED"
    );
  }
  return value;
}

async function latestEvent(
  m: EntityManager,
  contractId: string,
  cycleId: string
): Promise<DividendCycleFreeze | null> {
  return m.findOne(DividendCycleFreeze, {
    where: { contractId, cycleId },
    order: { sequence: "DESC" },
  });
}

/**
 * Issue #898 — throws 409 CYCLE_FROZEN when the cycle is frozen. Callers must
 * hold a lock the freeze transition also takes (the cycle's snapshot rows or
 * its payout scope) so the read cannot race a concurrent freeze.
 */
export async function assertCycleNotFrozen(
  m: EntityManager,
  contractId: string,
  cycleId: string
): Promise<void> {
  if ((await latestEvent(m, contractId, cycleId))?.action === "frozen") {
    throw new AppError(409, "Dividend cycle is frozen for review", "CYCLE_FROZEN");
  }
}

export class DividendCycleFreezeService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly log: AppLogger = defaultLogger
  ) {}

  freeze(actor: AdminActor, contractId: string, cycleId: string, reason: unknown) {
    return this.transition(actor, contractId, cycleId, "frozen", reason);
  }

  thaw(actor: AdminActor, contractId: string, cycleId: string, reason: unknown) {
    return this.transition(actor, contractId, cycleId, "thawed", reason);
  }

  async getState(contractId: string, cycleId: string) {
    const history = await this.dataSource.getRepository(DividendCycleFreeze).find({
      where: { contractId, cycleId },
      order: { sequence: "ASC" },
    });
    const latest = history[history.length - 1];
    return { contractId, cycleId, frozen: latest?.action === "frozen", history };
  }

  private async transition(
    actor: AdminActor,
    contractId: string,
    cycleId: string,
    action: DividendCycleFreezeAction,
    rawReason: unknown
  ): Promise<DividendCycleFreeze> {
    const reason = requireReason(rawReason);
    const event = await this.dataSource.transaction(async (m) => {
      // Same scope recordSnapshot takes, then the snapshot rows claims lock:
      // allocation changes and claims serialize behind the transition.
      await lockPayoutScope(m, `dividend:${contractId}:${cycleId}`);
      const qb = m
        .getRepository(DividendSnapshot)
        .createQueryBuilder("s")
        .where("s.contractId = :contractId AND s.cycleId = :cycleId", { contractId, cycleId });
      if (m.connection.options.type === "postgres") qb.setLock("pessimistic_write");
      if (!(await qb.getMany()).length) {
        throw new AppError(404, "Dividend cycle not found", "CYCLE_NOT_FOUND");
      }

      const latest = await latestEvent(m, contractId, cycleId);
      const frozen = latest?.action === "frozen";
      if (action === "frozen" && frozen) {
        throw new AppError(409, "Dividend cycle is already frozen", "CYCLE_ALREADY_FROZEN");
      }
      if (action === "thawed" && !frozen) {
        throw new AppError(409, "Dividend cycle is not frozen", "CYCLE_NOT_FROZEN");
      }
      return m.save(
        DividendCycleFreeze,
        m.create(DividendCycleFreeze, {
          contractId,
          cycleId,
          sequence: (latest?.sequence ?? 0) + 1,
          action,
          actorUserId: actor.id,
          reason,
        })
      );
    });

    this.log.info("Dividend cycle freeze state changed.", {
      event: `dividend_cycle_${action}`,
      contract_id: contractId,
      cycle_id: cycleId,
      actor_user_id: actor.id,
      actor_wallet: actor.stellarAddress,
      reason,
    });
    return event;
  }
}
