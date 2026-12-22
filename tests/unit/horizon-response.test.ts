import {
  HorizonValidationError,
  normalizeHorizonPayment,
  normalizeHorizonTransaction,
} from "../../src/utils/horizon-response";

describe("Horizon response normalization", () => {
  it("normalizes canonical Horizon memo fields", () => {
    expect(
      normalizeHorizonTransaction({ successful: true, memo: null, memo_type: "none" })
    ).toMatchObject({
      successful: true,
      memo: null,
      memoType: "none",
    });
    expect(
      normalizeHorizonPayment({ type: "payment", amount: "5", to: "GABC", asset_code: "USDC" })
    ).toMatchObject({
      destination: "GABC",
      assetCode: "USDC",
      assetIssuer: null,
    });
  });

  it("rejects provider-normalized aliases and malformed memo values", () => {
    expect(() =>
      normalizeHorizonTransaction({ successful: true, memo: "memo", memoType: "text" })
    ).toThrow(HorizonValidationError);
    expect(() =>
      normalizeHorizonTransaction({ successful: true, memo: 123, memo_type: "text" })
    ).toThrow(HorizonValidationError);
    expect(() =>
      normalizeHorizonTransaction({ successful: true, memo: "memo", memo_type: "none" })
    ).toThrow(HorizonValidationError);
    expect(() => normalizeHorizonTransaction({ successful: true })).toThrow(HorizonValidationError);
    expect(() =>
      normalizeHorizonPayment({
        type: "payment",
        amount: "5",
        to: "GABC",
        memoType: "hash",
        memo: "a".repeat(64),
      })
    ).toThrow(HorizonValidationError);
  });

  it("returns typed validation errors for malformed required fields", () => {
    expect(() => normalizeHorizonTransaction({})).toThrow(HorizonValidationError);
    expect(() => normalizeHorizonPayment({ type: "payment", amount: 5 })).toThrow(
      HorizonValidationError
    );
  });
});
