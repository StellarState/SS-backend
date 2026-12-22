import crypto from "crypto";
import type { DataSource } from "typeorm";
import type { AppLogger } from "../observability/logger";
import { logger as defaultLogger } from "../observability/logger";
import { DownloadGrant } from "../models/DownloadGrant.model";
import type { IPFSService } from "./ipfs.service";
import type { PortfolioService, PortfolioSummary, PortfolioPosition } from "./portfolio.service";
import { ServiceError } from "../utils/service-error";

export type DownloadAudience = "invoice-document" | "investor-export";

interface DownloadClaims {
  grantId: string;
  jobId: string;
  subjectId: string;
  audience: DownloadAudience;
  resourceId: string;
  expiresAt: number;
  maxDownloads: number;
}

export interface CreateDownloadLinkInput {
  subjectId: string;
  audience: DownloadAudience;
  resourceId: string;
  maxDownloads?: number;
}

export interface DownloadLink {
  jobId: string;
  url: string;
  expiresAt: string;
  maxDownloads: number;
}

export interface DownloadedFile {
  jobId: string;
  body: Buffer;
  contentType: string;
  filename: string;
}

const DEFAULT_DOWNLOAD_TTL_MS = 5 * 60 * 1000;
const MAX_DOWNLOADS_PER_LINK = 5;
const MAX_INVESTOR_EXPORT_POSITIONS = 10_000;

export class DownloadCapabilityService {
  private readonly repository;

  constructor(
    private readonly dataSource: DataSource,
    private readonly signingSecret: string,
    private readonly ipfsService: Pick<IPFSService, "downloadDocument">,
    private readonly portfolioService: Pick<PortfolioService, "getPortfolio">,
    private readonly appLogger: AppLogger = defaultLogger,
    private readonly ttlMs: number = DEFAULT_DOWNLOAD_TTL_MS
  ) {
    if (!signingSecret) {
      throw new Error("A download capability signing secret is required.");
    }
    if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
      throw new Error("Download capability TTL must be a positive integer.");
    }
    this.repository = dataSource.getRepository(DownloadGrant);
  }

  async createLink(input: CreateDownloadLinkInput): Promise<DownloadLink> {
    if (!input.subjectId || !input.resourceId) {
      throw new ServiceError(
        "invalid_download_request",
        "Download subject and resource are required.",
        400
      );
    }
    if (input.audience === "investor-export" && input.resourceId !== input.subjectId) {
      throw new ServiceError(
        "invalid_download_request",
        "Investor exports must target their owner.",
        400
      );
    }

    const maxDownloads = input.maxDownloads ?? 1;
    if (
      !Number.isInteger(maxDownloads) ||
      maxDownloads < 1 ||
      maxDownloads > MAX_DOWNLOADS_PER_LINK
    ) {
      throw new ServiceError(
        "invalid_download_request",
        `maxDownloads must be between 1 and ${MAX_DOWNLOADS_PER_LINK}.`,
        400
      );
    }

    const now = Date.now();
    const grantId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const expiresAt = now + this.ttlMs;
    const claims: DownloadClaims = {
      grantId,
      jobId,
      subjectId: input.subjectId,
      audience: input.audience,
      resourceId: input.resourceId,
      expiresAt,
      maxDownloads,
    };
    const token = this.signClaims(claims);
    const tokenDigest = crypto.createHash("sha256").update(token).digest("hex");

    await this.repository.save(
      this.repository.create({
        id: grantId,
        jobId,
        subjectId: input.subjectId,
        audience: input.audience,
        resourceId: input.resourceId,
        tokenDigest,
        expiresAt: new Date(expiresAt),
        maxDownloads,
        downloadCount: 0,
        attemptCount: 0,
        revokedAt: null,
        lastAttemptAt: null,
      })
    );

    this.appLogger.info("download.grant.created", {
      job_id: jobId,
      subject_id: input.subjectId,
      audience: input.audience,
      expires_at: new Date(expiresAt).toISOString(),
      max_downloads: maxDownloads,
    });

    return {
      jobId,
      url: `/api/v1/downloads/redeem?token=${encodeURIComponent(token)}`,
      expiresAt: new Date(expiresAt).toISOString(),
      maxDownloads,
    };
  }

  async consume(token: string, requesterId: string): Promise<DownloadedFile> {
    const claims = this.verifyToken(token);
    const grant = await this.repository.findOneBy({ id: claims.grantId });
    if (!grant || !this.matchesStoredGrant(token, claims, grant)) {
      throw this.unavailableError();
    }

    const now = new Date();
    if (requesterId !== claims.subjectId) {
      await this.recordAttempt(grant.id, now);
      this.appLogger.warn("download.grant.subject_mismatch", {
        job_id: grant.jobId,
        audience: grant.audience,
        requester_id: requesterId,
      });
      throw new ServiceError(
        "download_link_forbidden",
        "This download link belongs to another user.",
        403
      );
    }

    if (grant.revokedAt || grant.expiresAt.getTime() <= now.getTime()) {
      await this.recordAttempt(grant.id, now);
      throw this.unavailableError();
    }

    const consumed = await this.repository
      .createQueryBuilder()
      .update(DownloadGrant)
      .set({
        downloadCount: () => `"download_count" + 1`,
        attemptCount: () => `"attempt_count" + 1`,
        lastAttemptAt: now,
      })
      .where(
        `"id" = :id AND "revoked_at" IS NULL AND "expires_at" > :now AND "download_count" < "max_downloads"`,
        { id: grant.id, now }
      )
      .execute();

    if (consumed.affected !== 1) {
      await this.recordAttempt(grant.id, now);
      throw this.unavailableError();
    }

    try {
      const file = await this.createFile(grant);
      this.appLogger.info("download.grant.downloaded", {
        job_id: grant.jobId,
        subject_id: grant.subjectId,
        audience: grant.audience,
      });
      return file;
    } catch (error) {
      this.appLogger.warn("download.grant.delivery_failed", {
        job_id: grant.jobId,
        subject_id: grant.subjectId,
        audience: grant.audience,
        error: error instanceof Error ? error.message : "Unknown error",
      });
      throw error;
    }
  }

  async revoke(jobId: string, subjectId: string): Promise<{ jobId: string; revokedAt: string }> {
    const revokedAt = new Date();
    const result = await this.repository
      .createQueryBuilder()
      .update(DownloadGrant)
      .set({ revokedAt })
      .where(`"job_id" = :jobId AND "subject_id" = :subjectId AND "revoked_at" IS NULL`, {
        jobId,
        subjectId,
      })
      .execute();

    if (result.affected !== 1) {
      throw new ServiceError("download_link_not_found", "Download link not found.", 404);
    }

    this.appLogger.info("download.grant.revoked", {
      job_id: jobId,
      subject_id: subjectId,
      revoked_at: revokedAt.toISOString(),
    });

    return { jobId, revokedAt: revokedAt.toISOString() };
  }

  private signClaims(claims: DownloadClaims): string {
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signature = crypto
      .createHmac("sha256", this.signingSecret)
      .update(`download-capability:${payload}`)
      .digest("base64url");
    return `${payload}.${signature}`;
  }

  private verifyToken(token: string): DownloadClaims {
    if (typeof token !== "string" || token.length > 4096) {
      throw this.invalidTokenError();
    }

    const parts = token.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw this.invalidTokenError();
    }

    const [payload, signature] = parts;
    const expected = Buffer.from(
      crypto
        .createHmac("sha256", this.signingSecret)
        .update(`download-capability:${payload}`)
        .digest("base64url")
    );
    const supplied = Buffer.from(signature);
    if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) {
      throw this.invalidTokenError();
    }

    let claims: unknown;
    try {
      claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      throw this.invalidTokenError();
    }

    if (!this.isDownloadClaims(claims)) {
      throw this.invalidTokenError();
    }
    return claims;
  }

  private isDownloadClaims(value: unknown): value is DownloadClaims {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const claims = value as Record<string, unknown>;
    return (
      typeof claims.grantId === "string" &&
      typeof claims.jobId === "string" &&
      typeof claims.subjectId === "string" &&
      (claims.audience === "invoice-document" || claims.audience === "investor-export") &&
      typeof claims.resourceId === "string" &&
      typeof claims.expiresAt === "number" &&
      Number.isFinite(claims.expiresAt) &&
      Number.isInteger(claims.maxDownloads) &&
      (claims.maxDownloads as number) >= 1 &&
      (claims.maxDownloads as number) <= MAX_DOWNLOADS_PER_LINK
    );
  }

  private matchesStoredGrant(token: string, claims: DownloadClaims, grant: DownloadGrant): boolean {
    const expectedDigest = Buffer.from(
      crypto.createHash("sha256").update(token).digest("hex"),
      "hex"
    );
    const storedDigest = Buffer.from(grant.tokenDigest, "hex");
    return (
      expectedDigest.length === storedDigest.length &&
      crypto.timingSafeEqual(expectedDigest, storedDigest) &&
      grant.jobId === claims.jobId &&
      grant.subjectId === claims.subjectId &&
      grant.audience === claims.audience &&
      grant.resourceId === claims.resourceId &&
      grant.expiresAt.getTime() === claims.expiresAt &&
      grant.maxDownloads === claims.maxDownloads
    );
  }

  private async recordAttempt(grantId: string, attemptedAt: Date): Promise<void> {
    await this.repository
      .createQueryBuilder()
      .update(DownloadGrant)
      .set({
        attemptCount: () => `"attempt_count" + 1`,
        lastAttemptAt: attemptedAt,
      })
      .where(`"id" = :id`, { id: grantId })
      .execute();
  }

  private async createFile(grant: DownloadGrant): Promise<DownloadedFile> {
    if (grant.audience === "invoice-document") {
      const document = await this.ipfsService.downloadDocument(grant.resourceId);
      return {
        jobId: grant.jobId,
        body: document.body,
        contentType: document.contentType,
        filename: `invoice-document-${grant.resourceId}.bin`,
      };
    }

    const exportData = await this.getCompletePortfolio(grant.subjectId);
    return {
      jobId: grant.jobId,
      body: Buffer.from(JSON.stringify(exportData, null, 2), "utf8"),
      contentType: "application/json; charset=utf-8",
      filename: `investor-portfolio-${new Date().toISOString().slice(0, 10)}.json`,
    };
  }

  private async getCompletePortfolio(investorId: string): Promise<{
    generatedAt: string;
    summary: PortfolioSummary;
    positions: PortfolioPosition[];
  }> {
    let cursor: string | null = null;
    let summary: PortfolioSummary | undefined;
    const positions: PortfolioPosition[] = [];

    do {
      const page = await this.portfolioService.getPortfolio(investorId, { cursor, limit: 100 });
      summary ??= page.summary;
      positions.push(...page.positions);
      if (positions.length > MAX_INVESTOR_EXPORT_POSITIONS) {
        throw new ServiceError(
          "investor_export_too_large",
          `Investor exports are limited to ${MAX_INVESTOR_EXPORT_POSITIONS} positions.`,
          413
        );
      }

      if (page.hasMore && (!page.nextCursor || page.nextCursor === cursor)) {
        throw new ServiceError(
          "investor_export_pagination_failed",
          "Unable to complete the investor export.",
          503
        );
      }
      cursor = page.hasMore ? page.nextCursor : null;
    } while (cursor);

    if (!summary) {
      throw new ServiceError(
        "investor_export_failed",
        "Unable to generate the investor export.",
        503
      );
    }

    return {
      generatedAt: new Date().toISOString(),
      summary,
      positions,
    };
  }

  private invalidTokenError(): ServiceError {
    return new ServiceError("invalid_download_link", "Download link is invalid.", 401);
  }

  private unavailableError(): ServiceError {
    return new ServiceError(
      "download_link_unavailable",
      "Download link is expired, revoked, or has reached its download limit.",
      410
    );
  }
}
