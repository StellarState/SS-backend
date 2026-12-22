import {
  StellarMemoValidationError,
  validateStellarMemo,
  type StellarMemoType,
} from "./stellar-memo";

export class HorizonValidationError extends Error {
  readonly code = "invalid_horizon_response";

  constructor(message: string) {
    super(message);
    this.name = "HorizonValidationError";
  }
}

export interface NormalizedHorizonTransaction {
  successful: boolean;
  hash: string | null;
  memo: string | null;
  memoType: StellarMemoType | null;
}

export interface NormalizedHorizonPayment {
  id: string | null;
  type: string;
  amount: string | null;
  destination: string | null;
  sourceAccount: string | null;
  assetCode: string | null;
  assetIssuer: string | null;
  memo: string | null;
  memoType: StellarMemoType | null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function normalizeHorizonTransaction(value: unknown): NormalizedHorizonTransaction {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as { successful?: unknown }).successful !== "boolean"
  ) {
    throw new HorizonValidationError("Horizon transaction is missing required successful field");
  }
  const transaction = value as Record<string, unknown>;
  if ("memoType" in transaction) {
    throw new HorizonValidationError(
      "Horizon transaction contains a non-canonical memo_type field"
    );
  }
  const memo = normalizeHorizonMemo(transaction.memo_type, transaction.memo);
  return {
    successful: transaction.successful as boolean,
    hash: optionalString(transaction.hash),
    memo: memo?.value ?? null,
    memoType: memo?.type ?? null,
  };
}

export function normalizeHorizonPayment(value: unknown): NormalizedHorizonPayment {
  if (typeof value !== "object" || value === null) {
    throw new HorizonValidationError("Horizon payment must be an object");
  }
  const payment = value as Record<string, unknown>;
  if (
    typeof payment.type !== "string" ||
    typeof payment.amount !== "string" ||
    typeof payment.to !== "string"
  ) {
    throw new HorizonValidationError(
      "Horizon payment is missing required type, amount, or destination"
    );
  }
  if ("memoType" in payment) {
    throw new HorizonValidationError("Horizon payment contains a non-canonical memo_type field");
  }
  const memo = normalizeHorizonMemo(payment.memo_type, payment.memo, true);
  return {
    id: optionalString(payment.id),
    type: payment.type,
    amount: payment.amount,
    destination: payment.to,
    sourceAccount: optionalString(payment.source_account ?? payment.sourceAccount),
    assetCode: optionalString(payment.asset_code ?? payment.assetCode),
    assetIssuer: optionalString(payment.asset_issuer ?? payment.assetIssuer),
    memo: memo?.value ?? null,
    memoType: memo?.type ?? null,
  };
}

function normalizeHorizonMemo(memoType: unknown, memoValue: unknown, allowAbsent = false) {
  try {
    return validateStellarMemo(memoType, memoValue, allowAbsent);
  } catch (error) {
    if (error instanceof StellarMemoValidationError) {
      throw new HorizonValidationError(error.message);
    }
    throw error;
  }
}
