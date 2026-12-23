import { createHash } from "crypto";
import type { DataSource } from "typeorm";
import { PoolRebalance } from "../models/PoolRebalance.model";
import { ServiceError } from "../utils/service-error";

/**
 * Pool rebalance dry-run reports and snapshot-bound execution (issue #900).
 *
 * A dry-run turns the pending weight proposal for a pool into the concrete
 * transfers it implies (source allocation -> target allocation, amount in the
 * pool's smallest unit), validates them against the configured transfer
 * limits, and returns a `snapshot_id` that fingerprints everything the admin
 * reviewed. A dry-run only reads; it never writes.
 *
 * Execution must present that `snapshot_id`. The plan is recomputed from the
 * live data and rejected as stale if anything it depends on changed: the
 * proposal was superseded or already executed, the inputs differ, or the
 * limits were reconfigured. A pending -> executing compare-and-set makes
 * concurrent execution requests race to a single winner.
 */

/** Weights may carry up to this many decimal places. */
const WEIGHT_SCALE_DIGITS = 18;
const WEIGHT_SCALE = 10n ** BigInt(WEIGHT_SCALE_DIGITS);
const INTEGER_AMOUNT = /^\d+$/;
const DECIMAL_WEIGHT = new RegExp(`^\\d+(?:\\.\\d{1,${WEIGHT_SCALE_DIGITS}})?$`);
/** Bumped whenever the snapshot payload changes shape. */
const SNAPSHOT_VERSION = 1;
const MAX_AMOUNT_DIGITS = 30;

/** 1,000,000 units at 7 decimals (Stellar stroops). */
export const DEFAULT_MAX_TRANSFER_AMOUNT = 10_000_000_000_000n;
/** 5,000,000 units at 7 decimals. */
export const DEFAULT_MAX_TOTAL_TRANSFER_AMOUNT = 50_000_000_000_000n;

export interface PoolRebalanceLimits {
  /** Largest single transfer the rebalance may move. */
  maxTransferAmount: bigint;
  /** Largest sum of all transfers in one rebalance. */
  maxTotalTransferAmount: bigint;
}

export interface PlannedTransfer {
  source: string;
  target: string;
  amount: string;
  within_limit: boolean;
}

export interface ValidationIssue {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface RebalanceDryRunReport {
  rebalance_id: string;
  pool_id: string;
  status: PoolRebalance["status"];
  eta: string | null;
  eta_reached: boolean;
  proposed_at: string | null;
  total_value: string;
  snapshot_id: string;
  generated_at: string;
  limits: { max_transfer_amount: string; max_total_transfer_amount: string };
  current_allocations: Record<string, string>;
  target_allocations: Record<string, string>;
  transfers: PlannedTransfer[];
  total_transfer_amount: string;
  validation: {
    valid: boolean;
    executable_now: boolean;
    errors: ValidationIssue[];
    warnings: ValidationIssue[];
  };
}

export interface RebalanceExecutionRequest {
  rebalanceId: string;
  poolId: string;
  snapshotId: string;
  transfers: Array<{ source: string; target: string; amount: string }>;
  requestedBy: string;
}

export interface RebalanceExecutionResult {
  /** Transaction hash or another reference the executor returns. */
  reference?: string | null;
}

/** Submits an approved plan (e.g. to the pool contract). */
export interface PoolRebalanceExecutor {
  execute(request: RebalanceExecutionRequest): Promise<RebalanceExecutionResult>;
}

export interface RebalanceExecutionReceipt {
  rebalance_id: string;
  pool_id: string;
  status: "executing";
  snapshot_id: string;
  transfers: PlannedTransfer[];
  total_transfer_amount: string;
  reference: string | null;
  requested_by: string;
}

function parsePositiveAmount(raw: string | undefined, fallback: bigint, name: string): bigint {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = raw.trim();
  if (!INTEGER_AMOUNT.test(value) || BigInt(value) <= 0n) {
    throw new Error(`${name} must be a positive integer amount in the pool's smallest unit.`);
  }
  return BigInt(value);
}

/**
 * Reads POOL_REBALANCE_MAX_TRANSFER_AMOUNT and
 * POOL_REBALANCE_MAX_TOTAL_TRANSFER_AMOUNT (integers, smallest unit).
 * Malformed values throw instead of silently disabling the limit.
 */
export function loadPoolRebalanceLimits(env: NodeJS.ProcessEnv = process.env): PoolRebalanceLimits {
  return {
    maxTransferAmount: parsePositiveAmount(
      env.POOL_REBALANCE_MAX_TRANSFER_AMOUNT,
      DEFAULT_MAX_TRANSFER_AMOUNT,
      "POOL_REBALANCE_MAX_TRANSFER_AMOUNT"
    ),
    maxTotalTransferAmount: parsePositiveAmount(
      env.POOL_REBALANCE_MAX_TOTAL_TRANSFER_AMOUNT,
      DEFAULT_MAX_TOTAL_TRANSFER_AMOUNT,
      "POOL_REBALANCE_MAX_TOTAL_TRANSFER_AMOUNT"
    ),
  };
}

/** Validates the admin-supplied pool value (integer, smallest unit). */
export function parseTotalValue(raw: unknown): bigint {
  const value = typeof raw === "number" && Number.isSafeInteger(raw) ? String(raw) : raw;
  if (
    typeof value !== "string" ||
    !INTEGER_AMOUNT.test(value.trim()) ||
    value.trim().length > MAX_AMOUNT_DIGITS
  ) {
    throw new ServiceError(
      "INVALID_TOTAL_VALUE",
      "'total_value' must be a non-negative integer amount in the pool's smallest unit.",
      400
    );
  }
  return BigInt(value.trim());
}

type WeightParse =
  | { ok: true; weights: Map<string, bigint> }
  | { ok: false; issue: ValidationIssue };

function parseWeights(raw: unknown, field: "old_weights" | "new_weights"): WeightParse {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      issue: {
        code: "INVALID_WEIGHTS",
        message: `'${field}' is not a weight map.`,
        details: { field },
      },
    };
  }
  const weights = new Map<string, bigint>();
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const text = typeof value === "number" ? String(value) : value;
    if (typeof text !== "string" || !DECIMAL_WEIGHT.test(text.trim())) {
      return {
        ok: false,
        issue: {
          code: "INVALID_WEIGHTS",
          message: `'${field}.${key}' must be a non-negative decimal weight.`,
          details: { field, allocation: key },
        },
      };
    }
    const [whole, fraction = ""] = text.trim().split(".");
    weights.set(
      key,
      BigInt(whole) * WEIGHT_SCALE + BigInt(fraction.padEnd(WEIGHT_SCALE_DIGITS, "0"))
    );
  }
  return { ok: true, weights };
}

/**
 * Splits `total` across `keys` in proportion to `weights` with the
 * largest-remainder method, so the parts always sum to exactly `total`.
 * Ties go to the lexicographically smaller key, keeping it deterministic.
 */
function allocate(
  total: bigint,
  keys: string[],
  weights: Map<string, bigint>
): Map<string, bigint> {
  const weightSum = keys.reduce((sum, key) => sum + (weights.get(key) ?? 0n), 0n);
  const parts = new Map<string, bigint>();
  if (weightSum === 0n) {
    keys.forEach((key) => parts.set(key, 0n));
    return parts;
  }
  const remainders: Array<{ key: string; remainder: bigint }> = [];
  let assigned = 0n;
  for (const key of keys) {
    const scaled = total * (weights.get(key) ?? 0n);
    const share = scaled / weightSum;
    parts.set(key, share);
    assigned += share;
    remainders.push({ key, remainder: scaled % weightSum });
  }
  remainders.sort((a, b) =>
    a.remainder === b.remainder ? (a.key < b.key ? -1 : 1) : a.remainder > b.remainder ? -1 : 1
  );
  for (let i = 0; assigned < total; i += 1, assigned += 1n) {
    const key = remainders[i % remainders.length].key;
    parts.set(key, (parts.get(key) ?? 0n) + 1n);
  }
  return parts;
}

/** Pairs over-allocated sources with under-allocated targets, in key order. */
function matchTransfers(
  current: Map<string, bigint>,
  target: Map<string, bigint>,
  keys: string[]
): Array<{ source: string; target: string; amount: bigint }> {
  const sources = keys
    .map((key) => ({ key, amount: (current.get(key) ?? 0n) - (target.get(key) ?? 0n) }))
    .filter((entry) => entry.amount > 0n);
  const sinks = keys
    .map((key) => ({ key, amount: (target.get(key) ?? 0n) - (current.get(key) ?? 0n) }))
    .filter((entry) => entry.amount > 0n);

  const transfers: Array<{ source: string; target: string; amount: bigint }> = [];
  let s = 0;
  let t = 0;
  while (s < sources.length && t < sinks.length) {
    const amount = sources[s].amount < sinks[t].amount ? sources[s].amount : sinks[t].amount;
    transfers.push({ source: sources[s].key, target: sinks[t].key, amount });
    sources[s].amount -= amount;
    sinks[t].amount -= amount;
    if (sources[s].amount === 0n) s += 1;
    if (sinks[t].amount === 0n) t += 1;
  }
  return transfers;
}

function toRecord(map: Map<string, bigint>): Record<string, string> {
  return Object.fromEntries([...map.entries()].map(([key, value]) => [key, value.toString()]));
}

function sortedRecord(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw ?? null;
  return Object.fromEntries(
    Object.keys(raw as Record<string, unknown>)
      .sort()
      .map((key) => [key, String((raw as Record<string, unknown>)[key])])
  );
}

interface ComputedPlan {
  report: Omit<RebalanceDryRunReport, "generated_at" | "eta_reached" | "validation"> & {
    validation: { valid: boolean; errors: ValidationIssue[]; warnings: ValidationIssue[] };
  };
}

export class PoolRebalancePlanService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly limits: PoolRebalanceLimits = loadPoolRebalanceLimits(),
    private readonly executor?: PoolRebalanceExecutor,
    private readonly now: () => Date = () => new Date()
  ) {}

  private repo() {
    return this.dataSource.getRepository(PoolRebalance);
  }

  private async latestPending(poolId: string): Promise<PoolRebalance | null> {
    return this.repo().findOne({
      where: { poolId, status: "pending" as const },
      order: { proposedAt: "DESC" },
    });
  }

  /**
   * GET /admin/pools/:poolId/rebalances/dry-run — read-only report on the
   * latest pending proposal for the pool.
   */
  async dryRun(poolId: string, rawTotalValue: unknown): Promise<RebalanceDryRunReport> {
    const totalValue = parseTotalValue(rawTotalValue);
    const rebalance = await this.latestPending(poolId);
    if (!rebalance) {
      throw new ServiceError("REBALANCE_NOT_FOUND", "No pending rebalance for this pool.", 404);
    }
    return this.finish(this.computePlan(rebalance, totalValue), rebalance);
  }

  /**
   * POST /admin/pools/:poolId/rebalances/:rebalanceId/execute — runs the plan
   * the admin reviewed, or rejects it as stale.
   */
  async execute(input: {
    poolId: string;
    rebalanceId: string;
    snapshotId: unknown;
    totalValue: unknown;
    requestedBy: string;
  }): Promise<RebalanceExecutionReceipt> {
    if (typeof input.snapshotId !== "string" || !/^[0-9a-f]{64}$/.test(input.snapshotId)) {
      throw new ServiceError(
        "INVALID_SNAPSHOT_ID",
        "'snapshot_id' must be the value returned by the dry-run.",
        400
      );
    }
    const totalValue = parseTotalValue(input.totalValue);
    if (!this.executor) {
      throw new ServiceError(
        "REBALANCE_EXECUTOR_UNAVAILABLE",
        "Rebalance execution is not configured on this deployment.",
        503
      );
    }

    const repo = this.repo();
    const rebalance = await repo.findOne({
      where: { id: input.rebalanceId, poolId: input.poolId },
    });
    if (!rebalance) {
      throw new ServiceError("REBALANCE_NOT_FOUND", "Rebalance not found for this pool.", 404);
    }
    if (rebalance.status !== "pending") {
      throw this.stale("not_pending", { status: rebalance.status });
    }
    const latest = await this.latestPending(input.poolId);
    if (!latest) {
      // Claimed or executed since it was read above.
      throw this.stale("not_pending", {});
    }
    if (latest.id !== rebalance.id) {
      throw this.stale("superseded", { latest_rebalance_id: latest.id });
    }

    const plan = this.computePlan(rebalance, totalValue);
    if (plan.report.snapshot_id !== input.snapshotId) {
      throw this.stale("snapshot_mismatch", { current_snapshot_id: plan.report.snapshot_id });
    }
    if (!plan.report.validation.valid) {
      throw new ServiceError(
        "REBALANCE_VALIDATION_FAILED",
        "The rebalance plan failed validation and cannot be executed.",
        422,
        { errors: plan.report.validation.errors }
      );
    }
    if (!this.etaReached(rebalance)) {
      throw new ServiceError(
        "REBALANCE_ETA_NOT_REACHED",
        "The rebalance timelock has not elapsed yet.",
        409,
        { eta: rebalance.eta?.toISOString() ?? null }
      );
    }

    // Compare-and-set: of concurrent requests only one moves the row out of
    // `pending`; every other one sees affected = 0 and is rejected as stale.
    const claim = await repo.update(
      { id: rebalance.id, status: "pending" as const },
      { status: "executing" as const }
    );
    if (claim.affected !== 1) {
      throw this.stale("concurrent_execution", {});
    }

    const release = () =>
      repo.update(
        { id: rebalance.id, status: "executing" as const },
        { status: "pending" as const }
      );

    // A proposal that landed between the checks above and the claim still
    // supersedes this one.
    const newer = await this.latestPending(input.poolId);
    if (newer && (newer.proposedAt?.getTime() ?? 0) >= (rebalance.proposedAt?.getTime() ?? 0)) {
      await release();
      throw this.stale("superseded", { latest_rebalance_id: newer.id });
    }

    const transfers = plan.report.transfers.map(({ source, target, amount }) => ({
      source,
      target,
      amount,
    }));
    let result: RebalanceExecutionResult;
    try {
      result = await this.executor.execute({
        rebalanceId: rebalance.id,
        poolId: rebalance.poolId,
        snapshotId: input.snapshotId,
        transfers,
        requestedBy: input.requestedBy,
      });
    } catch (error) {
      await release();
      throw new ServiceError(
        "REBALANCE_EXECUTION_FAILED",
        "The rebalance could not be submitted; it remains pending.",
        502,
        { cause: error instanceof Error ? error.message : String(error) }
      );
    }

    return {
      rebalance_id: rebalance.id,
      pool_id: rebalance.poolId,
      status: "executing",
      snapshot_id: input.snapshotId,
      transfers: plan.report.transfers,
      total_transfer_amount: plan.report.total_transfer_amount,
      reference: result?.reference ?? null,
      requested_by: input.requestedBy,
    };
  }

  private stale(reason: string, details: Record<string, unknown>): ServiceError {
    return new ServiceError(
      "REBALANCE_STALE",
      "The reviewed rebalance snapshot is no longer current. Run a new dry-run.",
      409,
      { reason, ...details }
    );
  }

  private etaReached(rebalance: PoolRebalance): boolean {
    return !rebalance.eta || rebalance.eta.getTime() <= this.now().getTime();
  }

  private finish(plan: ComputedPlan, rebalance: PoolRebalance): RebalanceDryRunReport {
    const etaReached = this.etaReached(rebalance);
    const warnings = [...plan.report.validation.warnings];
    if (!etaReached) {
      warnings.push({
        code: "ETA_NOT_REACHED",
        message: "The rebalance timelock has not elapsed; execution will be refused until it does.",
        details: { eta: rebalance.eta?.toISOString() ?? null },
      });
    }
    return {
      ...plan.report,
      eta_reached: etaReached,
      generated_at: this.now().toISOString(),
      validation: {
        ...plan.report.validation,
        warnings,
        executable_now: plan.report.validation.valid && etaReached,
      },
    };
  }

  /** Pure: the same row, value and limits always give the same plan and snapshot. */
  private computePlan(rebalance: PoolRebalance, totalValue: bigint): ComputedPlan {
    const errors: ValidationIssue[] = [];
    const warnings: ValidationIssue[] = [];
    let current = new Map<string, bigint>();
    let target = new Map<string, bigint>();
    let transfers: PlannedTransfer[] = [];
    let totalTransfer = 0n;

    if (rebalance.status !== "pending") {
      errors.push({
        code: "REBALANCE_NOT_PENDING",
        message: `The rebalance is ${rebalance.status}, not pending.`,
      });
    }

    const oldParsed = parseWeights(rebalance.oldWeights, "old_weights");
    const newParsed = parseWeights(rebalance.newWeights, "new_weights");
    if (!oldParsed.ok) errors.push(oldParsed.issue);
    if (!newParsed.ok) errors.push(newParsed.issue);

    if (oldParsed.ok && newParsed.ok) {
      const keys = [...new Set([...oldParsed.weights.keys(), ...newParsed.weights.keys()])].sort();
      const oldSum = [...oldParsed.weights.values()].reduce((a, b) => a + b, 0n);
      const newSum = [...newParsed.weights.values()].reduce((a, b) => a + b, 0n);

      if (newSum === 0n) {
        errors.push({ code: "EMPTY_WEIGHTS", message: "'new_weights' must not all be zero." });
      } else if (oldSum === 0n && totalValue > 0n) {
        errors.push({
          code: "EMPTY_WEIGHTS",
          message:
            "'old_weights' are all zero, so the current allocation of the pool value is unknown.",
        });
      } else {
        current = allocate(totalValue, keys, oldParsed.weights);
        target = allocate(totalValue, keys, newParsed.weights);
        transfers = matchTransfers(current, target, keys).map((transfer) => {
          totalTransfer += transfer.amount;
          const withinLimit = transfer.amount <= this.limits.maxTransferAmount;
          if (!withinLimit) {
            errors.push({
              code: "TRANSFER_LIMIT_EXCEEDED",
              message: `Transfer ${transfer.source} -> ${transfer.target} exceeds the per-transfer limit.`,
              details: {
                source: transfer.source,
                target: transfer.target,
                amount: transfer.amount.toString(),
                limit: this.limits.maxTransferAmount.toString(),
              },
            });
          }
          return {
            source: transfer.source,
            target: transfer.target,
            amount: transfer.amount.toString(),
            within_limit: withinLimit,
          };
        });

        if (totalTransfer > this.limits.maxTotalTransferAmount) {
          errors.push({
            code: "TOTAL_TRANSFER_LIMIT_EXCEEDED",
            message: "The rebalance moves more than the total transfer limit.",
            details: {
              amount: totalTransfer.toString(),
              limit: this.limits.maxTotalTransferAmount.toString(),
            },
          });
        }
        if (transfers.length === 0) {
          warnings.push({
            code: "NO_TRANSFERS",
            message: "The proposed weights do not move any value at this pool value.",
          });
        }
      }
    }

    const limits = {
      max_transfer_amount: this.limits.maxTransferAmount.toString(),
      max_total_transfer_amount: this.limits.maxTotalTransferAmount.toString(),
    };
    const snapshotId = createHash("sha256")
      .update(
        JSON.stringify({
          v: SNAPSHOT_VERSION,
          rebalance_id: rebalance.id,
          pool_id: rebalance.poolId,
          status: rebalance.status,
          proposed_event_id: rebalance.proposedEventId ?? null,
          proposed_at: rebalance.proposedAt?.toISOString() ?? null,
          eta: rebalance.eta?.toISOString() ?? null,
          old_weights: sortedRecord(rebalance.oldWeights),
          new_weights: sortedRecord(rebalance.newWeights),
          total_value: totalValue.toString(),
          limits,
          transfers: transfers.map(({ source, target, amount }) => [source, target, amount]),
        })
      )
      .digest("hex");

    return {
      report: {
        rebalance_id: rebalance.id,
        pool_id: rebalance.poolId,
        status: rebalance.status,
        eta: rebalance.eta?.toISOString() ?? null,
        proposed_at: rebalance.proposedAt?.toISOString() ?? null,
        total_value: totalValue.toString(),
        snapshot_id: snapshotId,
        limits,
        current_allocations: toRecord(current),
        target_allocations: toRecord(target),
        transfers,
        total_transfer_amount: totalTransfer.toString(),
        validation: { valid: errors.length === 0, errors, warnings },
      },
    };
  }
}

export function createPoolRebalancePlanService(
  dataSource: DataSource,
  options: {
    limits?: PoolRebalanceLimits;
    executor?: PoolRebalanceExecutor;
    now?: () => Date;
  } = {}
): PoolRebalancePlanService {
  return new PoolRebalancePlanService(
    dataSource,
    options.limits ?? loadPoolRebalanceLimits(),
    options.executor,
    options.now
  );
}
