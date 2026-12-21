import { QueryFailedError } from "typeorm";
import { withTransientRetry } from "../src/utils/db-transient-retry";

function pgError(code: string): QueryFailedError {
  return new QueryFailedError("SELECT 1", [], { code } as unknown as Error);
}

describe("withTransientRetry", () => {
  it("returns the result on first-attempt success without retrying", async () => {
    const fn = jest.fn().mockResolvedValue("ok");
    const result = await withTransientRetry(fn, { operation: "test", baseDelayMs: 0 });
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries once on serialization_failure (40001) and then succeeds", async () => {
    const fn = jest
      .fn()
      .mockRejectedValueOnce(pgError("40001"))
      .mockResolvedValueOnce("ok");

    const result = await withTransientRetry(fn, { operation: "test", baseDelayMs: 0 });

    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("retries once on deadlock_detected (40P01)", async () => {
    const fn = jest
      .fn()
      .mockRejectedValueOnce(pgError("40P01"))
      .mockResolvedValueOnce("ok");

    const result = await withTransientRetry(fn, { operation: "test", baseDelayMs: 0 });

    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("fails immediately on a non-retryable database error", async () => {
    const fn = jest.fn().mockRejectedValue(pgError("23505"));

    await expect(withTransientRetry(fn, { operation: "test", baseDelayMs: 0 })).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("fails immediately on a non-database error", async () => {
    const fn = jest.fn().mockRejectedValue(new Error("not a db error"));

    await expect(withTransientRetry(fn, { operation: "test", baseDelayMs: 0 })).rejects.toThrow(
      "not a db error"
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("stops retrying once maxRetries is exhausted and rethrows the last error", async () => {
    const fn = jest.fn().mockRejectedValue(pgError("40001"));

    await expect(
      withTransientRetry(fn, { operation: "test", baseDelayMs: 0, maxRetries: 1 })
    ).rejects.toThrow();
    // One initial attempt plus exactly one retry — no unbounded retrying.
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("never calls fn more times than it actually needs to on success after exhausting retries", async () => {
    const fn = jest
      .fn()
      .mockRejectedValueOnce(pgError("40001"))
      .mockRejectedValueOnce(pgError("40001"))
      .mockResolvedValueOnce("ok");

    const result = await withTransientRetry(fn, {
      operation: "test",
      baseDelayMs: 0,
      maxRetries: 2,
    });

    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
  });
});
