import {
  connectWithBoundedRetry,
  isTransientConnectionError,
  PermanentConnectionError,
  RetriesExhaustedError,
} from "../src/config/connection-retry";

describe("isTransientConnectionError", () => {
  it("treats ECONNREFUSED as transient", () => {
    expect(isTransientConnectionError({ code: "ECONNREFUSED" })).toBe(true);
  });

  it("treats a Postgres invalid-password SQLSTATE as permanent", () => {
    expect(isTransientConnectionError({ code: "28P01" })).toBe(false);
  });

  it("treats ENOTFOUND (bad host) as permanent", () => {
    expect(isTransientConnectionError({ code: "ENOTFOUND" })).toBe(false);
  });

  it("treats an unrecognised error as permanent by default", () => {
    expect(isTransientConnectionError(new Error("something odd"))).toBe(false);
  });

  it("treats a malformed connection string message as permanent", () => {
    expect(isTransientConnectionError(new Error("invalid connection string"))).toBe(false);
  });

  it("treats 'database system is starting up' as transient", () => {
    expect(isTransientConnectionError(new Error("the database system is starting up"))).toBe(true);
  });
});

describe("connectWithBoundedRetry", () => {
  const instantSleep = async () => {};

  it("succeeds immediately without retrying on the first attempt", async () => {
    const connect = jest.fn().mockResolvedValue(undefined);

    await connectWithBoundedRetry(connect, { sleep: instantSleep });

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("retries a transient failure and eventually succeeds", async () => {
    const connect = jest
      .fn()
      .mockRejectedValueOnce({ code: "ECONNREFUSED" })
      .mockRejectedValueOnce({ code: "ECONNREFUSED" })
      .mockResolvedValueOnce(undefined);

    await connectWithBoundedRetry(connect, { maxAttempts: 5, sleep: instantSleep });

    expect(connect).toHaveBeenCalledTimes(3);
  });

  it("throws PermanentConnectionError immediately on a non-retryable failure, without retrying", async () => {
    const connect = jest
      .fn()
      .mockRejectedValue({ code: "28P01", message: "password authentication failed" });

    await expect(connectWithBoundedRetry(connect, { sleep: instantSleep })).rejects.toBeInstanceOf(
      PermanentConnectionError
    );
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("throws RetriesExhaustedError once maxAttempts is reached on persistent transient failures", async () => {
    const connect = jest.fn().mockRejectedValue({ code: "ECONNREFUSED" });

    await expect(
      connectWithBoundedRetry(connect, { maxAttempts: 3, sleep: instantSleep })
    ).rejects.toBeInstanceOf(RetriesExhaustedError);
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it("stops retrying once maxTotalDurationMs would be exceeded, even if maxAttempts is not reached", async () => {
    const connect = jest.fn().mockRejectedValue({ code: "ECONNREFUSED" });
    let fakeNow = 0;
    const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const sleep = async (ms: number) => {
      fakeNow += ms;
    };

    try {
      await expect(
        connectWithBoundedRetry(connect, {
          maxAttempts: 100,
          baseDelayMs: 1000,
          maxTotalDurationMs: 1500,
          sleep,
        })
      ).rejects.toBeInstanceOf(RetriesExhaustedError);

      // Should have given up well before 100 attempts thanks to the duration cap.
      expect(connect.mock.calls.length).toBeLessThan(10);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("reports the attempt count and last error on RetriesExhaustedError", async () => {
    const failure = { code: "ETIMEDOUT", message: "timed out" };
    const connect = jest.fn().mockRejectedValue(failure);

    try {
      await connectWithBoundedRetry(connect, { maxAttempts: 2, sleep: instantSleep });
      throw new Error("expected connectWithBoundedRetry to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(RetriesExhaustedError);
      expect((error as RetriesExhaustedError).attempts).toBe(2);
      expect((error as RetriesExhaustedError).lastError).toBe(failure);
    }
  });
});
