import express from "express";
import request from "supertest";
import { DataSource, getMetadataArgsStorage } from "typeorm";
import { DownloadGrant } from "../src/models/DownloadGrant.model";
import { createDownloadsRouter } from "../src/routes/downloads.routes";
import { createInvestorRouter } from "../src/routes/investor.routes";
import type { AuthService } from "../src/services/auth.service";
import { DownloadCapabilityService } from "../src/services/download-capability.service";
import { createErrorMiddleware } from "../src/middleware/error.middleware";
import type { AppLogger } from "../src/observability/logger";
import { logger } from "../src/observability/logger";
import { KYCStatus, UserType } from "../src/types/enums";

const portfolioSummary = {
  totalInvested: "100.0000",
  currentPortfolioValue: "105.0000",
  realisedReturns: "0.0000",
  realisedPnl: "0.0000",
};

describe("DownloadCapabilityService", () => {
  let dataSource: DataSource;
  let ipfsService: { downloadDocument: jest.Mock };
  let portfolioService: { getPortfolio: jest.Mock };
  let service: DownloadCapabilityService;
  let appLogger: AppLogger;

  beforeAll(async () => {
    for (const column of getMetadataArgsStorage().columns) {
      if (column.target === DownloadGrant && column.options.type === "timestamptz") {
        column.options.type = "datetime";
      }
    }

    dataSource = new DataSource({
      type: "sqlite",
      database: ":memory:",
      entities: [DownloadGrant],
      synchronize: true,
      logging: false,
    });
    await dataSource.initialize();
  });

  afterAll(async () => {
    if (dataSource.isInitialized) await dataSource.destroy();
  });

  beforeEach(async () => {
    await dataSource.getRepository(DownloadGrant).clear();
    ipfsService = {
      downloadDocument: jest.fn().mockResolvedValue({
        body: Buffer.from("invoice"),
        contentType: "application/octet-stream",
      }),
    };
    portfolioService = {
      getPortfolio: jest.fn().mockResolvedValue({
        summary: portfolioSummary,
        positions: [],
        nextCursor: null,
        hasMore: false,
      }),
    };
    appLogger = {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      child: jest.fn(),
    } as unknown as AppLogger;
    service = new DownloadCapabilityService(
      dataSource,
      "download-test-secret",
      ipfsService,
      portfolioService,
      appLogger
    );
  });

  it("binds links to their subject and allows only one successful redemption", async () => {
    const link = await service.createLink({
      subjectId: "investor-1",
      audience: "invoice-document",
      resourceId: "QmDocumentHash",
    });
    const token = tokenFromUrl(link.url);

    await expect(service.consume(token, "investor-2")).rejects.toMatchObject({
      statusCode: 403,
      code: "download_link_forbidden",
    });
    const downloaded = await service.consume(token, "investor-1");
    expect(downloaded.body.toString()).toBe("invoice");
    await expect(service.consume(token, "investor-1")).rejects.toMatchObject({
      statusCode: 410,
      code: "download_link_unavailable",
    });

    const grant = await dataSource
      .getRepository(DownloadGrant)
      .findOneByOrFail({ jobId: link.jobId });
    expect(grant).toMatchObject({ downloadCount: 1, attemptCount: 3 });
    expect(grant.lastAttemptAt).toBeInstanceOf(Date);
    expect(appLogger.info).toHaveBeenCalledWith(
      "download.grant.downloaded",
      expect.objectContaining({ job_id: link.jobId })
    );
  });

  it("rejects expired and revoked links and persists those attempts", async () => {
    const expiringService = new DownloadCapabilityService(
      dataSource,
      "download-test-secret",
      ipfsService,
      portfolioService,
      appLogger,
      1
    );
    const expiredLink = await expiringService.createLink({
      subjectId: "investor-1",
      audience: "invoice-document",
      resourceId: "QmExpiredDocument",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(
      expiringService.consume(tokenFromUrl(expiredLink.url), "investor-1")
    ).rejects.toMatchObject({ statusCode: 410 });

    const revokedLink = await service.createLink({
      subjectId: "investor-1",
      audience: "invoice-document",
      resourceId: "QmRevokedDocument",
    });
    await service.revoke(revokedLink.jobId, "investor-1");
    await expect(
      service.consume(tokenFromUrl(revokedLink.url), "investor-1")
    ).rejects.toMatchObject({ statusCode: 410 });

    const grants = await dataSource.getRepository(DownloadGrant).find();
    expect(grants.find((grant) => grant.jobId === expiredLink.jobId)).toMatchObject({
      attemptCount: 1,
      downloadCount: 0,
    });
    expect(grants.find((grant) => grant.jobId === revokedLink.jobId)).toMatchObject({
      attemptCount: 1,
      downloadCount: 0,
      revokedAt: expect.any(Date),
    });
    expect(appLogger.info).toHaveBeenCalledWith(
      "download.grant.revoked",
      expect.objectContaining({ job_id: revokedLink.jobId })
    );
  });

  it("atomically limits concurrent redemption to the configured count", async () => {
    const link = await service.createLink({
      subjectId: "investor-1",
      audience: "invoice-document",
      resourceId: "QmConcurrentDocument",
    });
    const token = tokenFromUrl(link.url);

    const results = await Promise.allSettled([
      service.consume(token, "investor-1"),
      service.consume(token, "investor-1"),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const grant = await dataSource
      .getRepository(DownloadGrant)
      .findOneByOrFail({ jobId: link.jobId });
    expect(grant.downloadCount).toBe(1);
    expect(grant.attemptCount).toBe(2);
    expect(ipfsService.downloadDocument).toHaveBeenCalledTimes(1);
  });

  it("exports the complete paginated portfolio as a one-time JSON download", async () => {
    portfolioService.getPortfolio
      .mockResolvedValueOnce({
        summary: portfolioSummary,
        positions: [{ investmentId: "investment-1" }],
        nextCursor: "next-page",
        hasMore: true,
      })
      .mockResolvedValueOnce({
        summary: portfolioSummary,
        positions: [{ investmentId: "investment-2" }],
        nextCursor: null,
        hasMore: false,
      });

    const link = await service.createLink({
      subjectId: "investor-1",
      audience: "investor-export",
      resourceId: "investor-1",
    });
    const file = await service.consume(tokenFromUrl(link.url), "investor-1");
    const exported = JSON.parse(file.body.toString("utf8"));

    expect(file.contentType).toBe("application/json; charset=utf-8");
    expect(exported.positions).toEqual([
      { investmentId: "investment-1" },
      { investmentId: "investment-2" },
    ]);
    expect(portfolioService.getPortfolio).toHaveBeenNthCalledWith(1, "investor-1", {
      cursor: null,
      limit: 100,
    });
    expect(portfolioService.getPortfolio).toHaveBeenNthCalledWith(2, "investor-1", {
      cursor: "next-page",
      limit: 100,
    });
  });

  it("rejects tampered capabilities and export links targeting another user", async () => {
    const link = await service.createLink({
      subjectId: "investor-1",
      audience: "invoice-document",
      resourceId: "QmTamperedDocument",
    });
    const token = tokenFromUrl(link.url);
    await expect(service.consume(`${token.slice(0, -1)}x`, "investor-1")).rejects.toMatchObject({
      statusCode: 401,
      code: "invalid_download_link",
    });
    await expect(
      service.createLink({
        subjectId: "investor-1",
        audience: "investor-export",
        resourceId: "investor-2",
      })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("serves protected investor export, redemption, and revocation routes", async () => {
    const now = new Date();
    const authService = {
      getCurrentUser: jest.fn(async (token: string) => ({
        id: token === "other-user" ? "investor-2" : "investor-1",
        stellarAddress: "GTESTWALLET",
        email: null,
        userType: token === "seller" ? UserType.SELLER : UserType.INVESTOR,
        kycStatus: KYCStatus.APPROVED,
        createdAt: now,
        updatedAt: now,
      })),
    } as unknown as AuthService;
    const app = express();
    app.use(express.json());
    app.use(
      "/investors",
      createInvestorRouter({ authService, downloadCapabilityService: service })
    );
    app.use(
      "/downloads",
      createDownloadsRouter({ authService, downloadCapabilityService: service })
    );
    app.use(createErrorMiddleware(logger));

    const issued = await request(app)
      .post("/investors/export")
      .set("Authorization", "Bearer investor")
      .expect(201);
    const link = issued.body.data as { jobId: string; url: string };
    const token = tokenFromUrl(link.url);

    await request(app)
      .get(`/downloads/redeem?token=${encodeURIComponent(token)}`)
      .set("Authorization", "Bearer other-user")
      .expect(403);
    const redeemed = await request(app)
      .get(`/downloads/redeem?token=${encodeURIComponent(token)}`)
      .set("Authorization", "Bearer investor")
      .expect(200);
    expect(redeemed.headers["content-disposition"]).toContain("attachment");
    expect(redeemed.headers["cache-control"]).toContain("no-store");

    await request(app).post("/investors/export").set("Authorization", "Bearer seller").expect(403);

    const revocable = await request(app)
      .post("/investors/export")
      .set("Authorization", "Bearer investor")
      .expect(201);
    await request(app)
      .delete(`/downloads/${revocable.body.data.jobId}`)
      .set("Authorization", "Bearer other-user")
      .expect(404);
    await request(app)
      .delete(`/downloads/${revocable.body.data.jobId}`)
      .set("Authorization", "Bearer investor")
      .expect(200);
  });
});

function tokenFromUrl(url: string): string {
  const token = new URL(url, "http://localhost").searchParams.get("token");
  if (!token) throw new Error("Download link did not include a token.");
  return token;
}
