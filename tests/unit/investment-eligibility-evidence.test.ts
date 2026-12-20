import crypto from "crypto";
import express from "express";
import request from "supertest";
import type { DataSource, EntityManager } from "typeorm";

jest.mock("../../src/middleware/redis-rate-limit.middleware", () => ({
  createInvestRateLimiter:
    () => (_req: express.Request, _res: express.Response, next: express.NextFunction) =>
      next(),
}));

import { createInvestmentRouter } from "../../src/routes/investment.routes";
import { createInvoiceInvestmentController } from "../../src/controllers/invoice-investment.controller";
import { createAdminInvestmentEligibilityRouter } from "../../src/routes/admin/investment-eligibility.routes";
import { createErrorMiddleware } from "../../src/middleware/error.middleware";
import { createAuthMiddleware } from "../../src/middleware/auth.middleware";
import { requireAdminRole } from "../../src/middleware/require-admin-role.middleware";
import {
  ACCREDITATION_POLICY_VERSION,
  INVESTMENT_ELIGIBILITY_POLICY_VERSION,
  RISK_PROFILE_POLICY_VERSION,
  stripPrivateEligibilityEvidence,
} from "../../src/lib/eligibility-evidence";
import { createInvoiceStateMachine } from "../../src/lib/invoice-state-machine";
import { AddInvestmentEligibilityEvidence1797597000000 } from "../../src/migrations/1797597000000-AddInvestmentEligibilityEvidence";
import { Investment } from "../../src/models/Investment.model";
import {
  ACCREDITATION_LIMITS,
  AccreditationStatus,
  AccreditationTier,
  InvestorAccreditation,
} from "../../src/models/InvestorAccreditation.model";
import { InvestorAcknowledgement } from "../../src/models/InvestorAcknowledgement.model";
import { Invoice } from "../../src/models/Invoice.model";
import type { InvestorRiskProfileService } from "../../src/services/investor-risk-profile.service";
import type { AuthService } from "../../src/services/auth.service";
import { InvestmentService } from "../../src/services/investment.service";
import { InvestmentStatus, InvoiceStatus, KYCStatus, UserType } from "../../src/types/enums";
import type { AppLogger } from "../../src/observability/logger";

const INVESTOR_WALLET = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const INVESTOR_ID = "investor-user-1";
const ADMIN_WALLET = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

function createMockLogger(): jest.Mocked<AppLogger> {
  return {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  } as unknown as jest.Mocked<AppLogger>;
}

describe("Investor eligibility evidence at investment time (#1018)", () => {
  const invoiceId = crypto.randomUUID();
  const ackAt = new Date("2026-12-01T10:00:00.000Z");
  const accExpiresAt = new Date("2027-12-01T00:00:00.000Z");

  let storedInvestments: Map<string, Investment>;
  let currentAccreditation: InvestorAccreditation;
  let currentRiskTier: "conservative" | "moderate" | "aggressive";
  let mockInvoice: Invoice;
  let mockDataSource: DataSource;
  let mockRiskProfileService: InvestorRiskProfileService;
  let service: InvestmentService;

  beforeEach(() => {
    storedInvestments = new Map();
    currentRiskTier = "moderate";
    currentAccreditation = {
      id: "acc-1",
      walletAddress: INVESTOR_WALLET,
      tier: AccreditationTier.ACCREDITED,
      status: AccreditationStatus.ACTIVE,
      verificationDate: new Date("2026-11-01T00:00:00.000Z"),
      verificationSource: "sensitive-kyc-vendor-ref",
      expiryDate: accExpiresAt,
      documentReference: "ipfs://private-accreditation-doc-cid",
      renewalSubmittedAt: null,
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
      updatedAt: new Date("2026-11-01T00:00:00.000Z"),
    };

    mockInvoice = {
      id: invoiceId,
      sellerId: "seller-1",
      invoiceNumber: "INV-1018",
      customerName: "Acme Corp",
      amount: "1000.0000",
      discountRate: "5.00",
      netAmount: "950.0000",
      fundedAmount: "0.0000",
      dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      ipfsHash: "QmDoc",
      riskScore: "48",
      requiresAccreditation: true,
      status: InvoiceStatus.PUBLISHED,
      smartContractId: null,
      rejectionReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      version: 1,
    } as unknown as Invoice;

    const createRepo = (entity: unknown) => {
      if (entity === InvestorAcknowledgement) {
        return {
          findOne: jest.fn().mockResolvedValue({
            id: "ack-1",
            walletAddress: INVESTOR_WALLET,
            termsVersion: "1",
            acknowledgedAt: ackAt,
          }),
        };
      }
      if (entity === InvestorAccreditation) {
        return {
          findOne: jest.fn().mockImplementation(async () => ({ ...currentAccreditation })),
        };
      }
      if (entity === Invoice) {
        return {
          findOne: jest.fn().mockResolvedValue(mockInvoice),
        };
      }
      if (entity === Investment) {
        return {
          findOne: jest.fn().mockImplementation(async ({ where }: { where: { id?: string } }) => {
            return where?.id ? (storedInvestments.get(where.id) ?? null) : null;
          }),
          createQueryBuilder: jest.fn().mockImplementation(() => {
            let targetId = "";
            const qb: {
              addSelect: jest.Mock;
              where: jest.Mock;
              getOne: jest.Mock;
            } = {
              addSelect: jest.fn().mockImplementation(() => qb),
              where: jest.fn((_sql: string, params: { id: string }) => {
                targetId = params.id;
                return qb;
              }),
              getOne: jest.fn(async () => storedInvestments.get(targetId) ?? null),
            };
            return qb;
          }),
        };
      }
      return {};
    };

    const manager = {
      findOne: jest
        .fn()
        .mockImplementation(async (entity: unknown, opts: { where: { id?: string } }) => {
          if (entity === Invoice) return mockInvoice;
          if (entity === Investment && opts?.where?.id) {
            return storedInvestments.get(opts.where.id) ?? null;
          }
          return null;
        }),
      find: jest.fn().mockResolvedValue([]),
      getRepository: jest.fn(createRepo),
      createQueryBuilder: jest.fn(() => {
        const qb = {
          setLock: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          andWhere: jest.fn().mockReturnThis(),
          setParameter: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue(mockInvoice),
          update: jest.fn().mockReturnThis(),
          set: jest.fn().mockReturnThis(),
          execute: jest.fn().mockResolvedValue({ affected: 1 }),
        };
        return qb;
      }),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
        ...data,
        createdAt: new Date("2026-12-18T12:00:00.000Z"),
      })),
      save: jest.fn(async (_entity: unknown, record: Investment) => {
        storedInvestments.set(record.id, { ...record });
        return { ...record };
      }),
    } as unknown as EntityManager;

    mockDataSource = {
      getRepository: jest.fn(createRepo),
      transaction: jest.fn(async (cb: (em: EntityManager) => Promise<unknown>) => cb(manager)),
    } as unknown as DataSource;

    mockRiskProfileService = {
      checkSuitability: jest.fn(async () => ({
        suitable: true,
        tier: currentRiskTier,
      })),
    } as unknown as InvestorRiskProfileService;

    service = new InvestmentService(
      mockDataSource,
      createInvoiceStateMachine(),
      undefined,
      mockRiskProfileService
    );
  });

  it("persists a privacy-minimized eligibility snapshot and policy version on createInvestment and preserves it if profile changes later", async () => {
    const saved = await service.createInvestment({
      invoiceId,
      investorId: INVESTOR_ID,
      investmentAmount: "100.0000",
      investorWallet: INVESTOR_WALLET,
      kycStatus: KYCStatus.APPROVED,
    });

    expect(saved.eligibilityPolicyVersion).toBe(INVESTMENT_ELIGIBILITY_POLICY_VERSION);
    expect(saved.eligibilityEvidence).toMatchObject({
      policyVersion: INVESTMENT_ELIGIBILITY_POLICY_VERSION,
      kycStatus: KYCStatus.APPROVED,
      acknowledgement: {
        termsVersion: "1",
        acknowledgedAt: ackAt.toISOString(),
      },
      accreditation: {
        policyVersion: ACCREDITATION_POLICY_VERSION,
        requiresAccreditation: true,
        tier: AccreditationTier.ACCREDITED,
        status: AccreditationStatus.ACTIVE,
        expiresAt: accExpiresAt.toISOString(),
        tierLimitUsd: ACCREDITATION_LIMITS[AccreditationTier.ACCREDITED],
      },
      suitability: {
        policyVersion: RISK_PROFILE_POLICY_VERSION,
        required: true,
        evaluated: true,
        suitable: true,
        investorRiskTier: "moderate",
        invoiceRiskCategory: "medium",
        invoiceRiskScore: 48,
      },
    });

    // Ensure sensitive PII/document fields are never copied into the evidence snapshot
    const serialized = JSON.stringify(saved.eligibilityEvidence);
    expect(serialized).not.toContain("private-accreditation-doc-cid");
    expect(serialized).not.toContain("sensitive-kyc-vendor-ref");
    expect(serialized).not.toContain("annualIncomeRange");
    expect(serialized).not.toContain("netWorthRange");

    // Mutate investor's current profile AFTER investment creation
    currentAccreditation.tier = AccreditationTier.UNACCREDITED;
    currentAccreditation.status = AccreditationStatus.REJECTED;
    currentRiskTier = "conservative";

    const audit = await service.getInvestmentEligibilityAudit(saved.id);
    expect(audit.eligibilityPolicyVersion).toBe(INVESTMENT_ELIGIBILITY_POLICY_VERSION);
    expect(audit.eligibilityEvidence?.accreditation.tier).toBe(AccreditationTier.ACCREDITED);
    expect(audit.eligibilityEvidence?.accreditation.status).toBe(AccreditationStatus.ACTIVE);
    expect(audit.eligibilityEvidence?.suitability.investorRiskTier).toBe("moderate");
  });

  it("persists eligibility evidence on investInInvoice and runs suitability check once", async () => {
    const result = await service.investInInvoice({
      invoiceId,
      investorId: INVESTOR_ID,
      walletAddress: INVESTOR_WALLET,
      amount: "200.0000",
      ledgerSequence: 42,
      kycStatus: KYCStatus.APPROVED,
    });

    expect(mockRiskProfileService.checkSuitability).toHaveBeenCalledTimes(1);
    expect(result.investment.eligibilityPolicyVersion).toBe(INVESTMENT_ELIGIBILITY_POLICY_VERSION);
    expect(result.investment.eligibilityEvidence?.suitability.suitable).toBe(true);
    expect(result.investment.eligibilityEvidence?.accreditation.tier).toBe(
      AccreditationTier.ACCREDITED
    );
  });

  it("exposes evidence only to authorized admin audit workflows and never on public investment routes", async () => {
    const resolveUser = async (token: string) => {
      if (token === "investor-token") {
        return {
          id: INVESTOR_ID,
          stellarAddress: INVESTOR_WALLET,
          userType: UserType.INVESTOR,
          kycStatus: KYCStatus.APPROVED,
          role: "investor",
        };
      }
      if (token === "admin-token") {
        return {
          id: "admin-1",
          stellarAddress: ADMIN_WALLET,
          userType: UserType.ADMIN,
          kycStatus: KYCStatus.APPROVED,
          role: "admin",
        };
      }
      throw new Error("Invalid token");
    };
    const mockAuthService = {
      verifyToken: jest.fn(resolveUser),
      getCurrentUser: jest.fn(resolveUser),
    } as unknown as AuthService;

    const app = express();
    app.use(express.json());
    app.use(
      "/api/v1/investments",
      createInvestmentRouter({
        investmentService: service,
        authService: mockAuthService,
      })
    );
    const invoiceInvestController = createInvoiceInvestmentController(service);
    app.post(
      "/api/v1/invoices/:id/invest",
      createAuthMiddleware(mockAuthService),
      invoiceInvestController.invest as express.RequestHandler
    );
    app.use(
      "/api/v1/admin",
      createAuthMiddleware(mockAuthService),
      requireAdminRole(),
      createAdminInvestmentEligibilityRouter({ investmentService: service })
    );
    app.use(createErrorMiddleware(createMockLogger()));

    // 1. POST /api/v1/investments must NOT expose eligibilityEvidence or eligibilityPolicyVersion
    const createRes = await request(app)
      .post("/api/v1/investments")
      .set("Authorization", "Bearer investor-token")
      .send({ invoiceId, investmentAmount: "100.0000" });

    expect(createRes.status).toBe(201);
    expect(createRes.body.data.id).toBeTruthy();
    expect(createRes.body.data.eligibilityEvidence).toBeUndefined();
    expect(createRes.body.data.eligibilityPolicyVersion).toBeUndefined();

    // 2. POST /api/v1/invoices/:id/invest must NOT expose eligibilityEvidence
    const investRes = await request(app)
      .post(`/api/v1/invoices/${invoiceId}/invest`)
      .set("Authorization", "Bearer investor-token")
      .send({ walletAddress: INVESTOR_WALLET, amount: "100.0000", ledgerSequence: 99 });

    expect(investRes.status).toBe(201);
    expect(investRes.body.data.investment.eligibilityEvidence).toBeUndefined();
    expect(investRes.body.data.investment.eligibilityPolicyVersion).toBeUndefined();

    const investmentId = createRes.body.data.id as string;

    // 3. Unauthenticated and non-admin callers cannot access audit evidence
    const unauthAudit = await request(app).get(
      `/api/v1/admin/investments/${investmentId}/eligibility-evidence`
    );
    expect(unauthAudit.status).toBe(401);

    const investorAudit = await request(app)
      .get(`/api/v1/admin/investments/${investmentId}/eligibility-evidence`)
      .set("Authorization", "Bearer investor-token");
    expect(investorAudit.status).toBe(403);

    // 4. Authorized admin retrieves the snapshot cleanly
    const adminAudit = await request(app)
      .get(`/api/v1/admin/investments/${investmentId}/eligibility-evidence`)
      .set("Authorization", "Bearer admin-token");

    expect(adminAudit.status).toBe(200);
    expect(adminAudit.body.success).toBe(true);
    expect(adminAudit.body.data).toMatchObject({
      investmentId,
      invoiceId,
      investorId: INVESTOR_ID,
      eligibilityPolicyVersion: INVESTMENT_ELIGIBILITY_POLICY_VERSION,
      eligibilityEvidence: {
        policyVersion: INVESTMENT_ELIGIBILITY_POLICY_VERSION,
        kycStatus: KYCStatus.APPROVED,
        accreditation: {
          tier: AccreditationTier.ACCREDITED,
          status: AccreditationStatus.ACTIVE,
        },
        suitability: {
          suitable: true,
          investorRiskTier: "moderate",
        },
      },
    });

    // 5. Unknown investment returns 404
    const missingAudit = await request(app)
      .get(`/api/v1/admin/investments/${crypto.randomUUID()}/eligibility-evidence`)
      .set("Authorization", "Bearer admin-token");
    expect(missingAudit.status).toBe(404);
  });

  it("stripPrivateEligibilityEvidence omits only private evidence keys", () => {
    const stripped = stripPrivateEligibilityEvidence({
      id: "inv-1",
      status: InvestmentStatus.PENDING,
      eligibilityPolicyVersion: INVESTMENT_ELIGIBILITY_POLICY_VERSION,
      eligibilityEvidence: { policyVersion: INVESTMENT_ELIGIBILITY_POLICY_VERSION },
    });
    expect(stripped).toEqual({ id: "inv-1", status: InvestmentStatus.PENDING });
  });

  it("migration up and down add and remove investment eligibility columns", async () => {
    const migration = new AddInvestmentEligibilityEvidence1797597000000();
    const query = jest.fn().mockResolvedValue(undefined);
    await migration.up({ query } as unknown as Parameters<typeof migration.up>[0]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("eligibility_policy_version"));
    expect(query).toHaveBeenCalledWith(expect.stringContaining("eligibility_evidence"));

    await migration.down({ query } as unknown as Parameters<typeof migration.down>[0]);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('DROP COLUMN IF EXISTS "eligibility_evidence"')
    );
  });
});
