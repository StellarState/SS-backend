import { DataSource, EntityManager, QueryFailedError, SelectQueryBuilder } from "typeorm";
import { AdminMetricsService } from "../src/services/admin-metrics.service";
import { Invoice } from "../src/models/Invoice.model";
import { InvoiceStatus } from "../src/types/enums";

describe("AdminMetricsService", () => {
  let mockQueryBuilder: jest.Mocked<SelectQueryBuilder<Invoice>>;
  let mockEntityManager: jest.Mocked<EntityManager>;
  let mockDataSource: jest.Mocked<DataSource>;
  let service: AdminMetricsService;

  beforeEach(() => {
    mockQueryBuilder = {
      andWhere: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([]),
    } as unknown as jest.Mocked<SelectQueryBuilder<Invoice>>;

    mockEntityManager = {
      query: jest.fn().mockResolvedValue(undefined),
      getRepository: jest.fn().mockReturnValue({
        createQueryBuilder: jest.fn().mockReturnValue(mockQueryBuilder),
      }),
    } as unknown as jest.Mocked<EntityManager>;

    mockDataSource = {
      transaction: jest.fn().mockImplementation((cb) => cb(mockEntityManager)),
    } as unknown as jest.Mocked<DataSource>;

    service = new AdminMetricsService(mockDataSource, 5000);
  });

  it("runs the whole computation inside one transaction with statement_timeout set first", async () => {
    await service.getMetrics({});

    expect(mockDataSource.transaction).toHaveBeenCalledTimes(1);
    expect(mockEntityManager.query).toHaveBeenCalledWith(
      "SET LOCAL statement_timeout = $1",
      [5000]
    );
  });

  it("reads through the transaction's own entity manager, not a connection outside it", async () => {
    await service.getMetrics({});
    expect(mockEntityManager.getRepository).toHaveBeenCalledWith(Invoice);
  });

  it("returns a 503 ADMIN_ANALYTICS_TIMEOUT error when the query is cancelled by the timeout", async () => {
    mockDataSource.transaction = jest.fn().mockImplementation(async () => {
      throw new QueryFailedError("SELECT 1", [], { code: "57014" } as unknown as Error);
    });

    await expect(service.getMetrics({})).rejects.toMatchObject({
      statusCode: 503,
      code: "ADMIN_ANALYTICS_TIMEOUT",
    });
  });

  it("does not mask an unrelated database error as a timeout", async () => {
    const unrelated = new QueryFailedError("SELECT 1", [], {
      code: "42601",
    } as unknown as Error);
    mockDataSource.transaction = jest.fn().mockImplementation(async () => {
      throw unrelated;
    });

    await expect(service.getMetrics({})).rejects.toBe(unrelated);
  });

  it("defaults the statement timeout from ADMIN_ANALYTICS_STATEMENT_TIMEOUT_MS when not passed explicitly", async () => {
    const original = process.env.ADMIN_ANALYTICS_STATEMENT_TIMEOUT_MS;
    process.env.ADMIN_ANALYTICS_STATEMENT_TIMEOUT_MS = "9000";
    try {
      const defaultedService = new AdminMetricsService(mockDataSource);
      await defaultedService.getMetrics({});
      expect(mockEntityManager.query).toHaveBeenCalledWith(
        "SET LOCAL statement_timeout = $1",
        [9000]
      );
    } finally {
      process.env.ADMIN_ANALYTICS_STATEMENT_TIMEOUT_MS = original;
    }
  });

  it("falls back to the 5s default when the env var is not a positive number", async () => {
    const original = process.env.ADMIN_ANALYTICS_STATEMENT_TIMEOUT_MS;
    process.env.ADMIN_ANALYTICS_STATEMENT_TIMEOUT_MS = "not-a-number";
    try {
      const defaultedService = new AdminMetricsService(mockDataSource);
      await defaultedService.getMetrics({});
      expect(mockEntityManager.query).toHaveBeenCalledWith(
        "SET LOCAL statement_timeout = $1",
        [5000]
      );
    } finally {
      process.env.ADMIN_ANALYTICS_STATEMENT_TIMEOUT_MS = original;
    }
  });

  it("still computes correct summary shape when rows are returned", async () => {
    mockQueryBuilder.getMany.mockResolvedValue([
      {
        status: InvoiceStatus.SETTLED,
        fundedAmount: "100.0000",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
    ] as unknown as Invoice[]);

    const summary = await service.getMetrics({});

    expect(summary.totalInvoices).toBe(1);
    expect(summary.invoiceStatusCounts[InvoiceStatus.SETTLED]).toBe(1);
  });
});
