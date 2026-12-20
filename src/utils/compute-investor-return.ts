import { computeInvestorReturn as computeScaledInvestorReturn } from "../lib/investor-return";

export class InvestorReturnValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvestorReturnValidationError";
  }
}

function assertBigInt(value: unknown, label: string): asserts value is bigint {
  if (typeof value !== "bigint") {
    throw new InvestorReturnValidationError(`${label} must be a bigint`);
  }
}

/**
 * Validates stroop-denominated inputs for the settlement flow and delegates
 * the arithmetic to the single canonical implementation in
 * `src/lib/investor-return.ts`, so every caller shares one calculation path.
 */
export function computeInvestorReturn(
  investorFundedStroops: bigint,
  totalFundedStroops: bigint,
  settledProceedsStroops: bigint
): bigint {
  assertBigInt(investorFundedStroops, "Investor funded amount");
  assertBigInt(totalFundedStroops, "Total funded amount");
  assertBigInt(settledProceedsStroops, "Settled proceeds");

  if (totalFundedStroops <= 0n) {
    throw new InvestorReturnValidationError(
      "Total funded amount must be greater than zero"
    );
  }

  if (
    investorFundedStroops < 0n ||
    settledProceedsStroops < 0n
  ) {
    throw new InvestorReturnValidationError(
      "All amounts must be non-negative"
    );
  }

  if (investorFundedStroops > totalFundedStroops) {
    throw new InvestorReturnValidationError(
      "Investor funded amount cannot exceed total funded amount"
    );
  }

  if (settledProceedsStroops === 0n || investorFundedStroops === 0n) {
    return 0n;
  }

  return computeScaledInvestorReturn(
    investorFundedStroops,
    totalFundedStroops,
    settledProceedsStroops
  );
}