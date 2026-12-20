import { createHash, randomUUID } from "crypto";
import Decimal from "decimal.js";
import { StrKey } from "@stellar/stellar-sdk";
import { ServiceError } from "../utils/service-error";

export const DEFAULT_MAX_ROYALTY_RECIPIENTS = 100;
export const DEFAULT_MAX_FRACTION_DECIMALS = 4; // 0.0001 = 1 basis point
export const BPS_DENOMINATOR = 10_000n;

export interface RoyaltySplitInput {
  address: string;
  /** Fractional share in (0, 1], e.g. "0.25" or 0.25 for 25%. */
  fraction: number | string;
}

export interface RoyaltySplitValidationRequest {
  distributionId: string;
  invoiceId: string;
  totalAmountStroops: bigint;
  feeRecipient: string;
  feeBps: number;
  splits: RoyaltySplitInput[];
  maxRecipients?: number;
  maxFractionDecimals?: number;
}

export interface RoyaltySplitAllocation {
  readonly address: string;
  readonly fraction: string;
  readonly bps: number;
  readonly amountStroops: string;
}

export interface RoyaltySplitSnapshot {
  readonly snapshotId: string;
  readonly distributionId: string;
  readonly invoiceId: string;
  readonly totalAmountStroops: string;
  readonly feeRecipient: string;
  readonly feeBps: number;
  readonly feeStroops: string;
  readonly distributableStroops: string;
  readonly recipientCount: number;
  readonly allocations: ReadonlyArray<RoyaltySplitAllocation>;
  readonly snapshotHash: string;
  readonly createdAt: string;
}

export interface RoyaltySplitSubmissionRecord {
  snapshot: RoyaltySplitSnapshot;
  transactionHash: string | null;
  ledger: number | null;
  reconciled: boolean;
  contractTotalStroops: string | null;
}

export interface RoyaltySplitSnapshotStore {
  saveImmutable(snapshot: RoyaltySplitSnapshot): Promise<void>;
  findBySnapshotId(snapshotId: string): Promise<RoyaltySplitSnapshot | null>;
  findByDistributionId(distributionId: string): Promise<RoyaltySplitSnapshot | null>;
  recordSubmission(
    snapshotId: string,
    submission: { transactionHash: string; ledger: number | null; contractTotalStroops: string }
  ): Promise<RoyaltySplitSubmissionRecord>;
  getSubmissionRecord(snapshotId: string): Promise<RoyaltySplitSubmissionRecord | null>;
}

export class InMemoryRoyaltySplitSnapshotStore implements RoyaltySplitSnapshotStore {
  private readonly bySnapshotId = new Map<string, RoyaltySplitSnapshot>();
  private readonly byDistributionId = new Map<string, string>();
  private readonly submissions = new Map<string, RoyaltySplitSubmissionRecord>();

  async saveImmutable(snapshot: RoyaltySplitSnapshot): Promise<void> {
    if (this.bySnapshotId.has(snapshot.snapshotId)) {
      throw new ServiceError(
        "ROYALTY_SNAPSHOT_IMMUTABLE",
        "Royalty split snapshot already exists and is immutable.",
        409
      );
    }
    if (this.byDistributionId.has(snapshot.distributionId)) {
      throw new ServiceError(
        "ROYALTY_SNAPSHOT_DUPLICATE",
        `Royalty split snapshot already exists for distribution '${snapshot.distributionId}'.`,
        409
      );
    }

    const frozenAllocations = Object.freeze(
      snapshot.allocations.map((a) => Object.freeze({ ...a }))
    );
    const frozenSnapshot = Object.freeze({
      ...snapshot,
      allocations: frozenAllocations,
    });

    this.bySnapshotId.set(snapshot.snapshotId, frozenSnapshot);
    this.byDistributionId.set(snapshot.distributionId, snapshot.snapshotId);
    this.submissions.set(snapshot.snapshotId, {
      snapshot: frozenSnapshot,
      transactionHash: null,
      ledger: null,
      reconciled: false,
      contractTotalStroops: null,
    });
  }

  async findBySnapshotId(snapshotId: string): Promise<RoyaltySplitSnapshot | null> {
    return this.bySnapshotId.get(snapshotId) ?? null;
  }

  async findByDistributionId(distributionId: string): Promise<RoyaltySplitSnapshot | null> {
    const id = this.byDistributionId.get(distributionId);
    return id ? (this.bySnapshotId.get(id) ?? null) : null;
  }

  async recordSubmission(
    snapshotId: string,
    submission: { transactionHash: string; ledger: number | null; contractTotalStroops: string }
  ): Promise<RoyaltySplitSubmissionRecord> {
    const existing = this.submissions.get(snapshotId);
    if (!existing) {
      throw new ServiceError(
        "ROYALTY_SNAPSHOT_NOT_FOUND",
        "Royalty split snapshot not found.",
        404
      );
    }
    const reconciled =
      BigInt(submission.contractTotalStroops) === BigInt(existing.snapshot.totalAmountStroops);

    const updated: RoyaltySplitSubmissionRecord = {
      snapshot: existing.snapshot,
      transactionHash: submission.transactionHash,
      ledger: submission.ledger,
      reconciled,
      contractTotalStroops: submission.contractTotalStroops,
    };
    this.submissions.set(snapshotId, updated);
    return updated;
  }

  async getSubmissionRecord(snapshotId: string): Promise<RoyaltySplitSubmissionRecord | null> {
    return this.submissions.get(snapshotId) ?? null;
  }
}

function isValidStellarRecipient(address: string): boolean {
  if (typeof address !== "string" || !address.trim()) {
    return false;
  }
  const trimmed = address.trim();
  return StrKey.isValidEd25519PublicKey(trimmed) || StrKey.isValidContract(trimmed);
}

const PLAIN_DECIMAL_REGEX = /^\d+(?:\.\d+)?$/;

function parseValidatedFraction(raw: number | string, maxDecimals: number, index: number): Decimal {
  let text: string;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new ServiceError(
        "INVALID_ROYALTY_SPLIT_FRACTION",
        `Split at index ${index} has a non-finite fraction.`,
        400
      );
    }
    text = String(raw);
    if (/[eE]/.test(text)) {
      // Expand small scientific notation (e.g. 1e-7) so precision check catches over-precision accurately
      text = new Decimal(raw).toFixed();
    }
  } else if (typeof raw === "string") {
    text = raw.trim();
  } else {
    throw new ServiceError(
      "INVALID_ROYALTY_SPLIT_FRACTION",
      `Split at index ${index} fraction must be a finite number or decimal string.`,
      400
    );
  }

  if (!PLAIN_DECIMAL_REGEX.test(text)) {
    throw new ServiceError(
      "INVALID_ROYALTY_SPLIT_FRACTION",
      `Split at index ${index} has a malformed or non-finite fraction "${text}".`,
      400
    );
  }

  const decimalPart = text.split(".")[1] ?? "";
  if (decimalPart.length > maxDecimals) {
    throw new ServiceError(
      "ROYALTY_SPLIT_OVER_PRECISION",
      `Split at index ${index} exceeds maximum allowed precision of ${maxDecimals} decimal places.`,
      400
    );
  }

  const parsed = new Decimal(text);
  if (!parsed.isFinite() || parsed.lte(0) || parsed.gt(1)) {
    throw new ServiceError(
      "INVALID_ROYALTY_SPLIT_FRACTION",
      `Split at index ${index} fraction must be strictly greater than 0 and at most 1.`,
      400
    );
  }

  return parsed;
}

/**
 * Validates royalty split fractions, precision, recipient count/uniqueness, and
 * totals, returning a deterministic, exact-stroop immutable snapshot suitable
 * for contract submission and post-settlement reconciliation.
 */
export function buildValidatedRoyaltySplitSnapshot(
  request: RoyaltySplitValidationRequest,
  now: () => Date = () => new Date()
): RoyaltySplitSnapshot {
  const maxRecipients = request.maxRecipients ?? DEFAULT_MAX_ROYALTY_RECIPIENTS;
  const maxFractionDecimals = request.maxFractionDecimals ?? DEFAULT_MAX_FRACTION_DECIMALS;

  if (!request.distributionId?.trim()) {
    throw new ServiceError("INVALID_ROYALTY_DISTRIBUTION", "distributionId is required.", 400);
  }
  if (!request.invoiceId?.trim()) {
    throw new ServiceError("INVALID_ROYALTY_DISTRIBUTION", "invoiceId is required.", 400);
  }
  if (typeof request.totalAmountStroops !== "bigint" || request.totalAmountStroops <= 0n) {
    throw new ServiceError(
      "INVALID_ROYALTY_TOTAL",
      "totalAmountStroops must be a positive bigint.",
      400
    );
  }
  if (
    typeof request.feeBps !== "number" ||
    !Number.isFinite(request.feeBps) ||
    !Number.isInteger(request.feeBps) ||
    request.feeBps < 0 ||
    request.feeBps > Number(BPS_DENOMINATOR)
  ) {
    throw new ServiceError(
      "INVALID_ROYALTY_FEE_BPS",
      `feeBps must be a finite integer between 0 and ${BPS_DENOMINATOR.toString()}.`,
      400
    );
  }
  if (!isValidStellarRecipient(request.feeRecipient)) {
    throw new ServiceError(
      "INVALID_ROYALTY_RECIPIENT",
      "feeRecipient must be a valid Stellar address.",
      400
    );
  }

  if (!Array.isArray(request.splits) || request.splits.length === 0) {
    throw new ServiceError(
      "EMPTY_ROYALTY_SPLITS",
      "At least one royalty recipient split is required.",
      400
    );
  }
  if (request.splits.length > maxRecipients) {
    throw new ServiceError(
      "ROYALTY_RECIPIENT_LIMIT_EXCEEDED",
      `Recipient count ${request.splits.length} exceeds maximum allowed (${maxRecipients}).`,
      400
    );
  }

  const seenAddresses = new Set<string>();
  const parsedSplits: Array<{ address: string; fraction: Decimal; bps: number }> = [];
  let fractionSum = new Decimal(0);

  for (let i = 0; i < request.splits.length; i += 1) {
    const entry = request.splits[i];
    if (!isValidStellarRecipient(entry.address)) {
      throw new ServiceError(
        "INVALID_ROYALTY_RECIPIENT",
        `Split at index ${i} has an invalid Stellar recipient address.`,
        400
      );
    }
    const normalizedAddress = entry.address.trim();
    if (seenAddresses.has(normalizedAddress)) {
      throw new ServiceError(
        "DUPLICATE_ROYALTY_RECIPIENT",
        `Duplicate royalty recipient address '${normalizedAddress}'.`,
        400
      );
    }
    seenAddresses.add(normalizedAddress);

    const fraction = parseValidatedFraction(entry.fraction, maxFractionDecimals, i);
    fractionSum = fractionSum.plus(fraction);
    const bpsDecimal = fraction.mul(10_000);
    if (!bpsDecimal.isInteger()) {
      throw new ServiceError(
        "ROYALTY_SPLIT_OVER_PRECISION",
        `Split at index ${i} cannot be represented as an exact basis-point integer.`,
        400
      );
    }
    parsedSplits.push({
      address: normalizedAddress,
      fraction,
      bps: bpsDecimal.toNumber(),
    });
  }

  if (!fractionSum.eq(1)) {
    throw new ServiceError(
      "ROYALTY_SPLIT_TOTAL_MISMATCH",
      `Royalty split fractions must sum to exactly 1.0000 (received ${fractionSum.toFixed(maxFractionDecimals)}).`,
      400
    );
  }

  const feeStroops = (request.totalAmountStroops * BigInt(request.feeBps)) / BPS_DENOMINATOR;
  const distributableStroops = request.totalAmountStroops - feeStroops;

  // Compute exact integer stroops per recipient and assign any rounding dust
  // deterministically so sum(allocations) + feeStroops === totalAmountStroops.
  const baseAmounts = parsedSplits.map(
    (s) => (distributableStroops * BigInt(s.bps)) / BPS_DENOMINATOR
  );
  const allocatedBase = baseAmounts.reduce((acc, v) => acc + v, 0n);
  let remainder = distributableStroops - allocatedBase;

  const allocations: RoyaltySplitAllocation[] = parsedSplits.map((s, idx) => {
    const bonus = remainder > 0n ? 1n : 0n;
    if (remainder > 0n) remainder -= 1n;
    const finalStroops = baseAmounts[idx] + bonus;
    return Object.freeze({
      address: s.address,
      fraction: s.fraction.toFixed(maxFractionDecimals),
      bps: s.bps,
      amountStroops: finalStroops.toString(),
    });
  });

  // Final reconciliation invariant check before creating snapshot
  const reconciledSum = allocations.reduce((acc, a) => acc + BigInt(a.amountStroops), 0n);
  if (reconciledSum + feeStroops !== request.totalAmountStroops) {
    throw new ServiceError(
      "ROYALTY_RECONCILIATION_MISMATCH",
      "Internal reconciliation error: recipient allocations plus fee do not equal total.",
      500
    );
  }

  const canonicalPayload = JSON.stringify({
    distributionId: request.distributionId.trim(),
    invoiceId: request.invoiceId.trim(),
    totalAmountStroops: request.totalAmountStroops.toString(),
    feeRecipient: request.feeRecipient.trim(),
    feeBps: request.feeBps,
    feeStroops: feeStroops.toString(),
    distributableStroops: distributableStroops.toString(),
    allocations,
  });

  const snapshotHash = createHash("sha256").update(canonicalPayload).digest("hex");

  return Object.freeze({
    snapshotId: randomUUID(),
    distributionId: request.distributionId.trim(),
    invoiceId: request.invoiceId.trim(),
    totalAmountStroops: request.totalAmountStroops.toString(),
    feeRecipient: request.feeRecipient.trim(),
    feeBps: request.feeBps,
    feeStroops: feeStroops.toString(),
    distributableStroops: distributableStroops.toString(),
    recipientCount: allocations.length,
    allocations: Object.freeze(allocations),
    snapshotHash,
    createdAt: now().toISOString(),
  });
}

export interface RoyaltyDistributionContractSubmitter {
  distributePayouts(input: {
    invoiceId: string;
    recipients: Array<{ address: string; amountStroops: bigint }>;
    totalAmountStroops: bigint;
    feeRecipient: string;
    feeBps: number;
  }): Promise<{ transactionHash: string; ledger: number | null }>;
}

/**
 * Orchestrates fail-closed royalty split validation, immutable snapshot
 * persistence, on-chain submission, and DB-to-contract total reconciliation.
 */
export class RoyaltySplitDistributionService {
  constructor(
    private readonly snapshotStore: RoyaltySplitSnapshotStore,
    private readonly contractSubmitter: RoyaltyDistributionContractSubmitter,
    private readonly now: () => Date = () => new Date()
  ) {}

  async distributeWithValidation(
    request: RoyaltySplitValidationRequest
  ): Promise<RoyaltySplitSubmissionRecord> {
    // 1. Validate completely before any persistence or contract call (zero side effects on failure)
    const snapshot = buildValidatedRoyaltySplitSnapshot(request, this.now);

    // 2. Persist immutable split snapshot for audit & reconciliation
    await this.snapshotStore.saveImmutable(snapshot);

    // 3. Submit validated exact-stroop legs to the payment distributor contract
    const result = await this.contractSubmitter.distributePayouts({
      invoiceId: snapshot.invoiceId,
      recipients: snapshot.allocations.map((a) => ({
        address: a.address,
        amountStroops: BigInt(a.amountStroops),
      })),
      totalAmountStroops: BigInt(snapshot.totalAmountStroops),
      feeRecipient: snapshot.feeRecipient,
      feeBps: snapshot.feeBps,
    });

    const contractTotalStroops = (
      snapshot.allocations.reduce((sum, a) => sum + BigInt(a.amountStroops), 0n) +
      BigInt(snapshot.feeStroops)
    ).toString();

    return this.snapshotStore.recordSubmission(snapshot.snapshotId, {
      transactionHash: result.transactionHash,
      ledger: result.ledger,
      contractTotalStroops,
    });
  }

  async reconcileSnapshot(
    snapshotId: string,
    onChainTotalStroops: bigint
  ): Promise<{
    snapshotId: string;
    reconciled: boolean;
    databaseTotalStroops: string;
    contractTotalStroops: string;
    deltaStroops: string;
  }> {
    const snapshot = await this.snapshotStore.findBySnapshotId(snapshotId);
    if (!snapshot) {
      throw new ServiceError(
        "ROYALTY_SNAPSHOT_NOT_FOUND",
        "Royalty split snapshot not found.",
        404
      );
    }

    const dbTotal = BigInt(snapshot.totalAmountStroops);
    const delta = onChainTotalStroops - dbTotal;
    return {
      snapshotId: snapshot.snapshotId,
      reconciled: delta === 0n,
      databaseTotalStroops: dbTotal.toString(),
      contractTotalStroops: onChainTotalStroops.toString(),
      deltaStroops: delta.toString(),
    };
  }
}
