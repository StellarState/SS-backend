import { createHash } from "crypto";

export type StellarMemoType = "none" | "text" | "id" | "hash" | "return";

export interface StellarMemo {
  type: StellarMemoType;
  value: string | null;
}

export interface InvestmentFundingMemo {
  type: "hash";
  value: string;
}

export class StellarMemoValidationError extends Error {
  readonly code = "invalid_stellar_memo";

  constructor(message: string) {
    super(message);
    this.name = "StellarMemoValidationError";
  }
}

const UINT64_MAX = 18_446_744_073_709_551_615n;
const MEMO_TYPES = new Set<StellarMemoType>(["none", "text", "id", "hash", "return"]);

function isStellarMemoType(value: unknown): value is StellarMemoType {
  return typeof value === "string" && MEMO_TYPES.has(value as StellarMemoType);
}

export function validateStellarMemo(
  memoType: unknown,
  memoValue: unknown,
  allowAbsent = false
): StellarMemo | null {
  if ((memoType === undefined || memoType === null) && memoValue === undefined && allowAbsent) {
    return null;
  }
  if (!isStellarMemoType(memoType)) {
    throw new StellarMemoValidationError(
      "Memo type must be one of none, text, id, hash, or return."
    );
  }

  if (memoType === "none") {
    if (memoValue !== undefined && memoValue !== null) {
      throw new StellarMemoValidationError("A none memo cannot include a value.");
    }
    return { type: memoType, value: null };
  }

  if (typeof memoValue !== "string") {
    throw new StellarMemoValidationError(`A ${memoType} memo must include a string value.`);
  }

  if (memoType === "text") {
    if (Buffer.from(memoValue, "utf8").toString("utf8") !== memoValue) {
      throw new StellarMemoValidationError("Text memo must be valid UTF-8.");
    }
    if (Buffer.byteLength(memoValue, "utf8") > 28) {
      throw new StellarMemoValidationError("Text memo cannot exceed 28 UTF-8 bytes.");
    }
    return { type: memoType, value: memoValue };
  }

  if (memoType === "id") {
    if (
      memoValue.length > 20 ||
      !/^(0|[1-9]\d*)$/.test(memoValue) ||
      BigInt(memoValue) > UINT64_MAX
    ) {
      throw new StellarMemoValidationError("ID memo must be a canonical unsigned 64-bit integer.");
    }
    return { type: memoType, value: memoValue };
  }

  if (!/^[0-9a-f]{64}$/.test(memoValue)) {
    throw new StellarMemoValidationError(
      `${memoType} memo must be 32 bytes encoded as lowercase hex.`
    );
  }
  return { type: memoType, value: memoValue };
}

export function createInvestmentFundingMemo(
  invoiceId: string,
  investmentId: string
): InvestmentFundingMemo {
  if (!invoiceId || !investmentId) {
    throw new Error("Invoice and investment IDs are required to create a funding memo.");
  }
  const value = createHash("sha256")
    .update(`stellar-settle:investment-funding:v1:${invoiceId}:${investmentId}`, "utf8")
    .digest("hex");
  return { type: "hash", value };
}

export function isInvestmentFundingMemo(
  memoType: unknown,
  memoValue: unknown,
  invoiceId: string,
  investmentId: string
): boolean {
  const expected = createInvestmentFundingMemo(invoiceId, investmentId);
  try {
    const memo = validateStellarMemo(memoType, memoValue);
    return memo?.type === expected.type && memo.value === expected.value;
  } catch (error) {
    if (error instanceof StellarMemoValidationError) return false;
    throw error;
  }
}
