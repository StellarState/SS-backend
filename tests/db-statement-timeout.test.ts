import { DataSource, EntityManager, QueryFailedError } from "typeorm";
import { runWithStatementTimeout } from "../src/utils/db-statement-timeout";
import { AppError } from "../src/utils/http-error";

describe("runWithStatementTimeout", () => {
  let mockEntityManager: jest.Mocked<EntityManager>;
  let mockDataSource: jest.Mocked<DataSource>;

  beforeEach(() => {
    mockEntityManager = {
      query: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<EntityManager>;
    mockDataSource = {
      transaction: jest.fn().mockImplementation((cb) => cb(mockEntityManager)),
    } as unknown as jest.Mocked<DataSource>;
  });

  it("sets statement_timeout for the duration of the call and returns fn's result", async () => {
    const fn = jest.fn().mockResolvedValue("rows");

    const result = await runWithStatementTimeout(mockDataSource, 5000, fn);

    expect(result).toBe("rows");
    expect(mockEntityManager.query).toHaveBeenCalledWith(
      "SET LOCAL statement_timeout = $1",
      [5000]
    );
    expect(fn).toHaveBeenCalledWith(mockEntityManager);
  });

  it("sets the timeout before calling fn", async () => {
    const calls: string[] = [];
    (mockEntityManager.query as jest.Mock).mockImplementation(async () => {
      calls.push("query");
    });
    const fn = jest.fn().mockImplementation(async () => {
      calls.push("fn");
    });

    await runWithStatementTimeout(mockDataSource, 5000, fn);

    expect(calls).toEqual(["query", "fn"]);
  });

  it("maps a 57014 query_canceled error to a 503 AppError without masking the timeout value", async () => {
    mockDataSource.transaction = jest.fn().mockImplementation(async () => {
      throw new QueryFailedError("SELECT 1", [], { code: "57014" } as unknown as Error);
    });

    await expect(runWithStatementTimeout(mockDataSource, 3000, jest.fn())).rejects.toMatchObject({
      statusCode: 503,
      code: "ADMIN_ANALYTICS_TIMEOUT",
    });
  });

  it("rethrows an unrelated database error unchanged, not masked as a timeout", async () => {
    const unrelated = new QueryFailedError("SELECT 1", [], {
      code: "23505",
    } as unknown as Error);
    mockDataSource.transaction = jest.fn().mockImplementation(async () => {
      throw unrelated;
    });

    await expect(runWithStatementTimeout(mockDataSource, 3000, jest.fn())).rejects.toBe(unrelated);
  });

  it("rethrows a non-database error unchanged", async () => {
    const generic = new Error("not postgres");
    mockDataSource.transaction = jest.fn().mockImplementation(async () => {
      throw generic;
    });

    await expect(runWithStatementTimeout(mockDataSource, 3000, jest.fn())).rejects.toBe(generic);
  });

  it("the mapped timeout error is an AppError instance", async () => {
    mockDataSource.transaction = jest.fn().mockImplementation(async () => {
      throw new QueryFailedError("SELECT 1", [], { code: "57014" } as unknown as Error);
    });

    try {
      await runWithStatementTimeout(mockDataSource, 3000, jest.fn());
      fail("expected runWithStatementTimeout to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
    }
  });
});
