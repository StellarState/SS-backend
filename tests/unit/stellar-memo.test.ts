import {
  createInvestmentFundingMemo,
  isInvestmentFundingMemo,
  StellarMemoValidationError,
  validateStellarMemo,
} from "../../src/utils/stellar-memo";

describe("Stellar memo validation", () => {
  it("accepts each canonical Stellar memo format", () => {
    expect(validateStellarMemo("none", null)).toEqual({ type: "none", value: null });
    expect(validateStellarMemo("text", "é".repeat(14))).toEqual({
      type: "text",
      value: "é".repeat(14),
    });
    expect(validateStellarMemo("id", "18446744073709551615")).toEqual({
      type: "id",
      value: "18446744073709551615",
    });
    expect(validateStellarMemo("hash", "a".repeat(64))).toEqual({
      type: "hash",
      value: "a".repeat(64),
    });
    expect(validateStellarMemo("return", "0".repeat(64))).toEqual({
      type: "return",
      value: "0".repeat(64),
    });
  });

  it("enforces the Stellar text memo byte limit, not the character count", () => {
    expect(validateStellarMemo("text", "a".repeat(28))?.value).toBe("a".repeat(28));
    expect(() => validateStellarMemo("text", "a".repeat(29))).toThrow(StellarMemoValidationError);
    expect(() => validateStellarMemo("text", "é".repeat(15))).toThrow(StellarMemoValidationError);
    expect(() => validateStellarMemo("text", "\uD800")).toThrow(StellarMemoValidationError);
  });

  it("rejects non-canonical IDs, unsupported types, and malformed hash bytes", () => {
    for (const id of ["", "-1", "+1", "01", "18446744073709551616", "1.0", "1e2"]) {
      expect(() => validateStellarMemo("id", id)).toThrow(StellarMemoValidationError);
    }
    for (const memo of ["A".repeat(64), "a".repeat(63), "a".repeat(65), "a".repeat(62) + "g"]) {
      expect(() => validateStellarMemo("hash", memo)).toThrow(StellarMemoValidationError);
      expect(() => validateStellarMemo("return", memo)).toThrow(StellarMemoValidationError);
    }
    expect(() => validateStellarMemo("text ", "x")).toThrow(StellarMemoValidationError);
    expect(() => validateStellarMemo("none", "x")).toThrow(StellarMemoValidationError);
    expect(validateStellarMemo(undefined, undefined, true)).toBeNull();
  });

  it("derives replay-safe funding references from both invoice and investment IDs", () => {
    const memo = createInvestmentFundingMemo("invoice-1", "investment-1");

    expect(memo.type).toBe("hash");
    expect(memo.value).toMatch(/^[0-9a-f]{64}$/);
    expect(isInvestmentFundingMemo(memo.type, memo.value, "invoice-1", "investment-1")).toBe(true);
    expect(isInvestmentFundingMemo(memo.type, memo.value, "invoice-2", "investment-1")).toBe(false);
    expect(isInvestmentFundingMemo(memo.type, memo.value, "invoice-1", "investment-2")).toBe(false);
  });
});
