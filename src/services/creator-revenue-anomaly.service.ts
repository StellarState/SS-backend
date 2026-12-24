import { randomUUID } from "crypto";
import { ServiceError } from "../utils/service-error";

export type CreatorRevenueType = "royalty" | "dividend";
export type AnomalyDirection = "spike" | "drop";
export type AnomalySeverity = "warning" | "critical";
export type AnomalySuppressionReason =
  | "INSUFFICIENT_SAMPLE_SIZE"
  | "ZERO_BASELINE_VARIANCE"
  | "WITHIN_THRESHOLD";

export interface RevenueAnomalyThresholds {
  windowSize: number;
  minSampleSize: number;
  spikeMultiplier: number;
  dropRatio: number;
  zScoreThreshold: number;
  maxStoredAnomalies: number;
}

export const DEFAULT_REVENUE_ANOMALY_THRESHOLDS: RevenueAnomalyThresholds = {
  windowSize: 14,
  minSampleSize: 5,
  spikeMultiplier: 3.0,
  dropRatio: 0.25,
  zScoreThreshold: 3.0,
  maxStoredAnomalies: 1000,
};

export interface RevenueMovementInput {
  creatorId: string;
  revenueType: CreatorRevenueType;
  /** Positive numeric or decimal-string amount; used for deviation math only and never exposed in anomaly records. */
  amount: number | string;
  observedAt?: Date;
}

export interface RevenueAnomalyRecord {
  readonly id: string;
  readonly creatorId: string;
  readonly creatorRef: string;
  readonly revenueType: CreatorRevenueType;
  readonly direction: AnomalyDirection;
  readonly severity: AnomalySeverity;
  readonly deviationRatio: number;
  readonly zScore: number | null;
  readonly sampleSize: number;
  readonly windowSize: number;
  readonly reason: string;
  readonly detectedAt: string;
}

export interface RevenueEvaluationResult {
  detected: boolean;
  suppressed: boolean;
  suppressionReason: AnomalySuppressionReason | null;
  sampleSize: number;
  anomaly: RevenueAnomalyRecord | null;
}

export interface GroupedRevenueAnomalies {
  creatorId: string;
  creatorRef: string;
  revenueType: CreatorRevenueType;
  count: number;
  latestSeverity: AnomalySeverity;
  latestDetectedAt: string;
  anomalies: RevenueAnomalyRecord[];
}

export function validateRevenueAnomalyThresholds(
  input?: Partial<RevenueAnomalyThresholds>
): RevenueAnomalyThresholds {
  const merged: RevenueAnomalyThresholds = {
    ...DEFAULT_REVENUE_ANOMALY_THRESHOLDS,
    ...(input ?? {}),
  };

  if (!Number.isInteger(merged.windowSize) || merged.windowSize < 3 || merged.windowSize > 1000) {
    throw new ServiceError(
      "INVALID_ANOMALY_THRESHOLDS",
      "windowSize must be an integer between 3 and 1000.",
      400
    );
  }
  if (
    !Number.isInteger(merged.minSampleSize) ||
    merged.minSampleSize < 2 ||
    merged.minSampleSize > merged.windowSize
  ) {
    throw new ServiceError(
      "INVALID_ANOMALY_THRESHOLDS",
      `minSampleSize must be an integer between 2 and windowSize (${merged.windowSize}).`,
      400
    );
  }
  if (
    typeof merged.spikeMultiplier !== "number" ||
    !Number.isFinite(merged.spikeMultiplier) ||
    merged.spikeMultiplier <= 1 ||
    merged.spikeMultiplier > 100
  ) {
    throw new ServiceError(
      "INVALID_ANOMALY_THRESHOLDS",
      "spikeMultiplier must be a finite number in (1, 100].",
      400
    );
  }
  if (
    typeof merged.dropRatio !== "number" ||
    !Number.isFinite(merged.dropRatio) ||
    merged.dropRatio <= 0 ||
    merged.dropRatio >= 1
  ) {
    throw new ServiceError(
      "INVALID_ANOMALY_THRESHOLDS",
      "dropRatio must be a finite number strictly between 0 and 1.",
      400
    );
  }
  if (
    typeof merged.zScoreThreshold !== "number" ||
    !Number.isFinite(merged.zScoreThreshold) ||
    merged.zScoreThreshold < 1.5 ||
    merged.zScoreThreshold > 20
  ) {
    throw new ServiceError(
      "INVALID_ANOMALY_THRESHOLDS",
      "zScoreThreshold must be a finite number between 1.5 and 20.",
      400
    );
  }
  if (
    !Number.isInteger(merged.maxStoredAnomalies) ||
    merged.maxStoredAnomalies < 10 ||
    merged.maxStoredAnomalies > 10_000
  ) {
    throw new ServiceError(
      "INVALID_ANOMALY_THRESHOLDS",
      "maxStoredAnomalies must be an integer between 10 and 10000.",
      400
    );
  }

  return merged;
}

function maskCreatorRef(creatorId: string): string {
  const trimmed = creatorId.trim();
  if (trimmed.length <= 10) {
    return trimmed;
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

function parseMovementAmount(raw: number | string): number {
  const num = typeof raw === "number" ? raw : Number(raw.trim());
  if (!Number.isFinite(num) || num < 0) {
    throw new ServiceError(
      "INVALID_REVENUE_AMOUNT",
      "Movement amount must be a finite non-negative number.",
      400
    );
  }
  return num;
}

export interface CreatorRevenueAnomalyServiceDependencies {
  thresholds?: Partial<RevenueAnomalyThresholds>;
  onAlert?: (anomaly: RevenueAnomalyRecord) => Promise<void> | void;
  now?: () => Date;
}

/**
 * Detects unusual creator royalty and dividend revenue movements using bounded
 * rolling sample windows and validated thresholds without mutating payouts or
 * exposing raw payout amounts.
 */
export class CreatorRevenueAnomalyService {
  private readonly thresholds: RevenueAnomalyThresholds;
  private readonly windows = new Map<string, number[]>();
  private readonly anomalies: RevenueAnomalyRecord[] = [];
  private readonly onAlert?: (anomaly: RevenueAnomalyRecord) => Promise<void> | void;
  private readonly now: () => Date;

  constructor(deps: CreatorRevenueAnomalyServiceDependencies = {}) {
    this.thresholds = validateRevenueAnomalyThresholds(deps.thresholds);
    this.onAlert = deps.onAlert;
    this.now = deps.now ?? (() => new Date());
  }

  getThresholds(): RevenueAnomalyThresholds {
    return { ...this.thresholds };
  }

  async evaluateMovement(input: RevenueMovementInput): Promise<RevenueEvaluationResult> {
    const creatorId = input.creatorId?.trim();
    if (!creatorId) {
      throw new ServiceError("INVALID_REVENUE_MOVEMENT", "creatorId is required.", 400);
    }
    if (input.revenueType !== "royalty" && input.revenueType !== "dividend") {
      throw new ServiceError(
        "INVALID_REVENUE_MOVEMENT",
        "revenueType must be 'royalty' or 'dividend'.",
        400
      );
    }

    const amount = parseMovementAmount(input.amount);
    const key = `${creatorId}::${input.revenueType}`;
    const baseline = this.windows.get(key) ?? [];
    const sampleSize = baseline.length;

    let result: RevenueEvaluationResult;

    if (sampleSize < this.thresholds.minSampleSize) {
      result = {
        detected: false,
        suppressed: true,
        suppressionReason: "INSUFFICIENT_SAMPLE_SIZE",
        sampleSize,
        anomaly: null,
      };
    } else {
      const mean = baseline.reduce((sum, v) => sum + v, 0) / sampleSize;
      const variance = baseline.reduce((sum, v) => sum + (v - mean) ** 2, 0) / sampleSize;
      const stdDev = Math.sqrt(variance);

      if (mean <= 0) {
        result = {
          detected: false,
          suppressed: true,
          suppressionReason: "ZERO_BASELINE_VARIANCE",
          sampleSize,
          anomaly: null,
        };
      } else {
        const ratio = amount / mean;
        const zScore = stdDev > 0 ? (amount - mean) / stdDev : null;
        const isSpike =
          ratio >= this.thresholds.spikeMultiplier &&
          (zScore === null || zScore >= this.thresholds.zScoreThreshold);
        const isDrop =
          ratio <= this.thresholds.dropRatio &&
          (zScore === null || Math.abs(zScore) >= this.thresholds.zScoreThreshold);

        if (!isSpike && !isDrop) {
          result = {
            detected: false,
            suppressed: false,
            suppressionReason: "WITHIN_THRESHOLD",
            sampleSize,
            anomaly: null,
          };
        } else {
          const direction: AnomalyDirection = isSpike ? "spike" : "drop";
          const severity: AnomalySeverity =
            (isSpike && ratio >= this.thresholds.spikeMultiplier * 2) ||
            (isDrop && ratio <= this.thresholds.dropRatio / 2)
              ? "critical"
              : "warning";

          const roundedRatio = Number(ratio.toFixed(4));
          const roundedZ = zScore !== null ? Number(zScore.toFixed(4)) : null;
          const observedAt = (input.observedAt ?? this.now()).toISOString();

          const anomaly: RevenueAnomalyRecord = Object.freeze({
            id: randomUUID(),
            creatorId,
            creatorRef: maskCreatorRef(creatorId),
            revenueType: input.revenueType,
            direction,
            severity,
            deviationRatio: roundedRatio,
            zScore: roundedZ,
            sampleSize,
            windowSize: this.thresholds.windowSize,
            reason:
              direction === "spike"
                ? `Observed ${input.revenueType} movement is ${roundedRatio}x baseline mean across ${sampleSize} samples.`
                : `Observed ${input.revenueType} movement dropped to ${roundedRatio}x baseline mean across ${sampleSize} samples.`,
            detectedAt: observedAt,
          });

          this.anomalies.unshift(anomaly);
          if (this.anomalies.length > this.thresholds.maxStoredAnomalies) {
            this.anomalies.length = this.thresholds.maxStoredAnomalies;
          }

          if (this.onAlert) {
            await this.onAlert(anomaly);
          }

          result = {
            detected: true,
            suppressed: false,
            suppressionReason: null,
            sampleSize,
            anomaly,
          };
        }
      }
    }

    // Record normal observations into the bounded rolling window; avoid poisoning
    // baseline with extreme anomalous spikes/drops.
    if (!result.detected) {
      const updated = [...baseline, amount];
      if (updated.length > this.thresholds.windowSize) {
        updated.splice(0, updated.length - this.thresholds.windowSize);
      }
      this.windows.set(key, updated);
    }

    return result;
  }

  getGroupedAnomalies(filters?: { creatorId?: string; revenueType?: CreatorRevenueType }): {
    groups: GroupedRevenueAnomalies[];
    totalAnomalies: number;
    thresholds: RevenueAnomalyThresholds;
  } {
    const filtered = this.anomalies.filter((a) => {
      if (filters?.creatorId && a.creatorId !== filters.creatorId) return false;
      if (filters?.revenueType && a.revenueType !== filters.revenueType) return false;
      return true;
    });

    const groupedMap = new Map<string, GroupedRevenueAnomalies>();
    for (const anomaly of filtered) {
      const groupKey = `${anomaly.creatorId}::${anomaly.revenueType}`;
      const existing = groupedMap.get(groupKey);
      if (!existing) {
        groupedMap.set(groupKey, {
          creatorId: anomaly.creatorId,
          creatorRef: anomaly.creatorRef,
          revenueType: anomaly.revenueType,
          count: 1,
          latestSeverity: anomaly.severity,
          latestDetectedAt: anomaly.detectedAt,
          anomalies: [anomaly],
        });
      } else {
        existing.count += 1;
        existing.anomalies.push(anomaly);
      }
    }

    return {
      groups: Array.from(groupedMap.values()),
      totalAnomalies: filtered.length,
      thresholds: this.getThresholds(),
    };
  }
}
