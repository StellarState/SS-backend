import cron from "node-cron";
import type { DataSource } from "typeorm";
import { Not, In } from "typeorm";
import {
  PoolRebalanceIntent,
  TERMINAL_INTENT_STATUSES,
} from "../models/PoolRebalanceIntent.model";
import type { PoolRebalanceIntentService } from "../services/pool-rebalance-intent.service";
import { logger as defaultLogger, type AppLogger } from "../observability/logger";

export interface PoolRebalanceIntentWorkerDependencies {
  dataSource: DataSource;
  intentService: PoolRebalanceIntentService;
  /** Cron expression for the recovery tick. Default: every 2 minutes. */
  cronExpression?: string;
  isMaintenanceMode?: () => boolean;
  logger?: AppLogger;
  /**
   * Maximum age (ms) before a non-terminal intent is considered stuck and
   * eligible for a recovery tick. Default: 5 minutes.
   */
  stuckThresholdMs?: number;
}

const DEFAULT_CRON = "*/2 * * * *";
const DEFAULT_STUCK_THRESHOLD_MS = 5 * 60 * 1000;

/**
 * Recovery worker for pool rebalance intents (issue #901).
 *
 * On each tick it:
 * 1. Loads all non-terminal intents older than `stuckThresholdMs`.
 * 2. Calls `intentService.resume()` on each, which drives the state machine
 *    forward (retrying pending steps or continuing compensation).
 *
 * This ensures partial rebalances cannot silently remain in `executing` or
 * `compensating` after a crash or provider outage.
 */
export class PoolRebalanceIntentWorker {
  private cronJob: cron.ScheduledTask | null = null;
  private isRunning = false;

  private readonly dataSource: DataSource;
  private readonly intentService: PoolRebalanceIntentService;
  private readonly cronExpression: string;
  private readonly isMaintenanceMode: () => boolean;
  private readonly logger: AppLogger;
  private readonly stuckThresholdMs: number;

  constructor(deps: PoolRebalanceIntentWorkerDependencies) {
    this.dataSource = deps.dataSource;
    this.intentService = deps.intentService;
    this.cronExpression = deps.cronExpression ?? DEFAULT_CRON;
    this.isMaintenanceMode = deps.isMaintenanceMode ?? (() => false);
    this.logger = deps.logger ?? defaultLogger;
    this.stuckThresholdMs = deps.stuckThresholdMs ?? DEFAULT_STUCK_THRESHOLD_MS;
  }

  start(): void {
    if (this.cronJob) {
      this.logger.warn("Pool rebalance intent worker already running.");
      return;
    }
    this.cronJob = cron.schedule(this.cronExpression, async () => {
      if (this.isMaintenanceMode()) {
        this.logger.info("Skipping pool rebalance intent worker tick during maintenance mode.");
        return;
      }
      if (this.isRunning) {
        this.logger.info("Pool rebalance intent worker already running; skipping tick.");
        return;
      }
      await this.tick();
    });
    this.logger.info("Pool rebalance intent worker started.", {
      cron_expression: this.cronExpression,
    });
  }

  stop(): void {
    if (this.cronJob) {
      this.cronJob.stop();
      this.cronJob = null;
      this.logger.info("Pool rebalance intent worker stopped.");
    }
  }

  /**
   * Processes stuck non-terminal intents. Public so integration tests can
   * drive it without waiting for a cron tick.
   */
  async tick(): Promise<{ resumed: number; failed: number }> {
    this.isRunning = true;
    const startedAt = Date.now();
    let resumed = 0;
    let failed = 0;

    try {
      this.logger.info("Pool rebalance intent worker tick started.");

      const cutoff = new Date(Date.now() - this.stuckThresholdMs);
      const nonTerminalStatuses = ["pending", "executing", "compensating"] as const;

      const repo = this.dataSource.getRepository(PoolRebalanceIntent);
      // Find intents that are non-terminal AND whose last_attempted_at is
      // either null (never attempted) or older than the stuck threshold.
      const stuck = await repo
        .createQueryBuilder("intent")
        .where("intent.status IN (:...statuses)", { statuses: nonTerminalStatuses })
        .andWhere(
          "(intent.last_attempted_at IS NULL OR intent.last_attempted_at < :cutoff)",
          { cutoff }
        )
        .orderBy("intent.created_at", "ASC")
        .take(50)
        .getMany();

      this.logger.info("Pool rebalance intent worker found stuck intents.", {
        count: stuck.length,
      });

      for (const intent of stuck) {
        try {
          await this.intentService.resume(intent.id);
          resumed++;
          this.logger.info("Pool rebalance intent resumed.", {
            intent_id: intent.id,
            pool_id: intent.poolId,
            status: intent.status,
          });
        } catch (err) {
          failed++;
          this.logger.error("Pool rebalance intent resume failed.", {
            intent_id: intent.id,
            pool_id: intent.poolId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      this.logger.info("Pool rebalance intent worker tick completed.", {
        resumed,
        failed,
        duration_ms: Date.now() - startedAt,
      });
    } catch (err) {
      this.logger.error("Pool rebalance intent worker tick error.", {
        error: err instanceof Error ? err.message : String(err),
        duration_ms: Date.now() - startedAt,
      });
    } finally {
      this.isRunning = false;
    }

    return { resumed, failed };
  }
}

export function createPoolRebalanceIntentWorker(
  deps: PoolRebalanceIntentWorkerDependencies
): PoolRebalanceIntentWorker {
  return new PoolRebalanceIntentWorker(deps);
}
