import "reflect-metadata";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import { Keypair } from "@stellar/stellar-sdk";
import { DataSource, getMetadataArgsStorage } from "typeorm";

import { User } from "../../src/models/User.model";
import { UserAuditLog } from "../../src/models/UserAuditLog.model";
import { Invoice } from "../../src/models/Invoice.model";
import { Investment } from "../../src/models/Investment.model";
import { Transaction } from "../../src/models/Transaction.model";
import { KYCVerification } from "../../src/models/KYCVerification.model";
import { KycHistory } from "../../src/models/KycHistory.model";
import { Notification } from "../../src/models/Notification.model";
import { SecondaryListing } from "../../src/models/SecondaryListing.model";
import { Watchlist } from "../../src/models/Watchlist.model";
import { DividendSnapshot } from "../../src/models/DividendSnapshot.model";
import { DividendClaim } from "../../src/models/DividendClaim.model";
import { DividendAllocation } from "../../src/models/DividendAllocation.model";
import { DividendDistribution } from "../../src/models/DividendDistribution.model";
import { DividendCycleFreeze } from "../../src/models/DividendCycleFreeze.model";
import { IssuerSuspensionAppeal } from "../../src/models/IssuerSuspensionAppeal.model";
import { PayoutAddress } from "../../src/models/PayoutAddress.model";
import { PayoutAttempt } from "../../src/models/PayoutAttempt.model";
import { DividendCycleFreezeService } from "../../src/services/dividend-cycle-freeze.service";
import { DividendReconciliationService } from "../../src/services/dividend-reconciliation.service";
import { IssuerSuspensionAppealService } from "../../src/services/issuer-suspension-appeal.service";
import {
  getPayoutAddressPolicy,
  PayoutAddressService,
  resolvePayoutDestination,
} from "../../src/services/payout-address.service";
import { createSuspendedWalletGuard } from "../../src/middleware/suspended-wallet.middleware";
import { createAuthMiddleware } from "../../src/middleware/auth.middleware";
import { PayoutClaimsService } from "../../src/services/payout-claims.service";
import { createAdminGovernanceRouter } from "../../src/routes/admin/governance.routes";
import {
  createPayoutAddressRouter,
  createSuspensionAppealRouter,
} from "../../src/routes/governance.routes";
import { createErrorMiddleware } from "../../src/middleware/error.middleware";
import type { AuthService } from "../../src/services/auth.service";
import type { AppLogger } from "../../src/observability/logger";
import { KYCStatus, UserType } from "../../src/types/enums";

const silent: AppLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silent,
};

const wallet = () => Keypair.random().publicKey();

let ds: DataSource;

beforeAll(async () => {
  // Map Postgres-only column types for sqlite, as the other sqlite suites do.
  const sqliteTypes: Record<string, string> = {
    timestamptz: "datetime",
    timestamp: "datetime",
    jsonb: "text",
    enum: "varchar",
  };
  for (const col of getMetadataArgsStorage().columns) {
    const mapped = sqliteTypes[String(col.options.type)];
    if (mapped) col.options.type = mapped as unknown as typeof col.options.type;
  }
  ds = new DataSource({
    type: "sqlite",
    database: ":memory:",
    synchronize: true,
    logging: false,
    entities: [
      User,
      // User's string-named relations need their targets registered.
      Invoice,
      Investment,
      Transaction,
      KYCVerification,
      KycHistory,
      Notification,
      SecondaryListing,
      Watchlist,
      UserAuditLog,
      DividendSnapshot,
      DividendClaim,
      DividendAllocation,
      DividendDistribution,
      DividendCycleFreeze,
      IssuerSuspensionAppeal,
      PayoutAddress,
      PayoutAttempt,
    ],
  });
  await ds.initialize();
});

afterAll(async () => {
  await ds.destroy();
});

async function makeUser(userType: UserType, overrides: Partial<User> = {}): Promise<User> {
  return ds.getRepository(User).save(
    ds.getRepository(User).create({
      stellarAddress: wallet(),
      userType,
      kycStatus: KYCStatus.APPROVED,
      isKycVerified: true,
      isSuspended: false,
      ...overrides,
    })
  );
}

const actor = (u: User) => ({ id: u.id, stellarAddress: u.stellarAddress, userType: u.userType });

async function codeOf(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

async function snapshot(contractId: string, cycleId: string, holder: string) {
  return ds.getRepository(DividendSnapshot).save(
    ds.getRepository(DividendSnapshot).create({
      contractId,
      cycleId,
      revision: 1,
      issuerWallet: wallet(),
      snapshotHash: "h".repeat(64),
      allocations: [{ allocationId: "a1", wallet: holder, amount: "10.0000" }],
      totalAmount: "10.0000",
      contractTotal: "10.0000",
      contractClaimed: null,
      isCurrent: true,
      locked: false,
      cycleFrequency: "monthly",
      txHash: null,
      ledgerSequence: null,
      distributedAt: new Date(),
      reconciliationStatus: "pending",
      retryCount: 0,
      retryAt: null,
      report: null,
    })
  );
}

describe("#898 dividend cycle freeze and thaw", () => {
  it("blocks claims and allocation changes while frozen and resumes after thaw", async () => {
    const admin = await makeUser(UserType.ADMIN);
    const holder = wallet();
    const snap = await snapshot("CFREEZE", "cycle-1", holder);
    const freeze = new DividendCycleFreezeService(ds, silent);
    const claims = new PayoutClaimsService(ds);
    const recon = new DividendReconciliationService(ds);

    expect(await codeOf(freeze.freeze(actor(admin), "CFREEZE", "cycle-1", " "))).toBe(
      "REASON_REQUIRED"
    );
    await freeze.freeze(actor(admin), "CFREEZE", "cycle-1", "allocation review");
    expect(await codeOf(freeze.freeze(actor(admin), "CFREEZE", "cycle-1", "again"))).toBe(
      "CYCLE_ALREADY_FROZEN"
    );

    expect(await codeOf(claims.requestDividend(holder, snap.id, 1))).toBe("CYCLE_FROZEN");
    expect(
      await codeOf(
        recon.recordSnapshot(
          {
            contractId: "CFREEZE",
            cycleId: "cycle-1",
            revision: 2,
            issuerWallet: snap.issuerWallet,
            totalAmount: "10.0000",
            cycleFrequency: "monthly",
            txHash: "t".repeat(64),
            ledgerSequence: 1,
            distributedAt: new Date(),
          } as never,
          []
        )
      )
    ).toBe("CYCLE_FROZEN");

    await freeze.thaw(actor(admin), "CFREEZE", "cycle-1", "review complete");
    const attempt = await claims.requestDividend(holder, snap.id, 1);
    expect(attempt.net).toBe("10.0000");

    const state = await freeze.getState("CFREEZE", "cycle-1");
    expect(state.frozen).toBe(false);
    expect(state.history.map((h) => [h.action, h.actorUserId, h.reason])).toEqual([
      ["frozen", admin.id, "allocation review"],
      ["thawed", admin.id, "review complete"],
    ]);
  });

  it("a payout reserved before a freeze cannot be submitted until thaw", async () => {
    const admin = await makeUser(UserType.ADMIN);
    const holder = wallet();
    const snap = await snapshot("CFREEZE", "cycle-bind", holder);
    const freeze = new DividendCycleFreezeService(ds, silent);
    const claims = new PayoutClaimsService(ds);
    const attempt = await claims.requestDividend(holder, snap.id, 1);

    await freeze.freeze(actor(admin), "CFREEZE", "cycle-bind", "review");
    expect(await codeOf(claims.bindTransaction(attempt.key, "a".repeat(64), holder))).toBe(
      "CYCLE_FROZEN"
    );
    await freeze.thaw(actor(admin), "CFREEZE", "cycle-bind", "done");
    expect((await claims.bindTransaction(attempt.key, "a".repeat(64), holder)).txHash).toBe(
      "a".repeat(64)
    );
  });

  it("rejects thawing an unfrozen cycle and unknown cycles", async () => {
    const admin = await makeUser(UserType.ADMIN);
    await snapshot("CFREEZE", "cycle-2", wallet());
    const freeze = new DividendCycleFreezeService(ds, silent);
    expect(await codeOf(freeze.thaw(actor(admin), "CFREEZE", "cycle-2", "x"))).toBe(
      "CYCLE_NOT_FROZEN"
    );
    expect(await codeOf(freeze.freeze(actor(admin), "CFREEZE", "missing", "x"))).toBe(
      "CYCLE_NOT_FOUND"
    );
  });

  it("a repeated freeze cannot add a second transition", async () => {
    const admin = await makeUser(UserType.ADMIN);
    await snapshot("CFREEZE", "cycle-3", wallet());
    const freeze = new DividendCycleFreezeService(ds, silent);
    await freeze.freeze(actor(admin), "CFREEZE", "cycle-3", "a");
    expect(await codeOf(freeze.freeze(actor(admin), "CFREEZE", "cycle-3", "b"))).toBe(
      "CYCLE_ALREADY_FROZEN"
    );
    expect((await freeze.getState("CFREEZE", "cycle-3")).history).toHaveLength(1);
  });
});

describe("#891 issuer suspension appeals", () => {
  it("only suspended issuers may appeal, with reason and evidence", async () => {
    const appeals = new IssuerSuspensionAppealService(ds, undefined, silent);
    const investor = await makeUser(UserType.INVESTOR, { isSuspended: true });
    const activeSeller = await makeUser(UserType.SELLER);
    const seller = await makeUser(UserType.SELLER, { isSuspended: true });

    const body = { reason: "Mistaken flag", evidence: "Bank statement ref 123" };
    expect(await codeOf(appeals.submit(investor.id, body))).toBe("APPEAL_NOT_ELIGIBLE");
    expect(await codeOf(appeals.submit(activeSeller.id, body))).toBe("NOT_SUSPENDED");
    expect(await codeOf(appeals.submit(seller.id, { reason: "x" }))).toBe("REASON_REQUIRED");

    const appeal = await appeals.submit(seller.id, body);
    expect(appeal.status).toBe("pending");
    expect(await codeOf(appeals.submit(seller.id, body))).toBe("APPEAL_ALREADY_OPEN");
  });

  it("keeps the suspension until approval; a second decision cannot override the first", async () => {
    const notifications = { createNotification: jest.fn().mockResolvedValue(undefined) };
    const appeals = new IssuerSuspensionAppealService(ds, notifications as never, silent);
    const admin1 = await makeUser(UserType.ADMIN);
    const admin2 = await makeUser(UserType.ADMIN);
    const seller = await makeUser(UserType.BOTH, { isSuspended: true, suspendedAt: new Date() });

    const appeal = await appeals.submit(seller.id, { reason: "r", evidence: "e" });
    await appeals.startReview(actor(admin1), appeal.id);
    expect((await ds.getRepository(User).findOneByOrFail({ id: seller.id })).isSuspended).toBe(
      true
    );

    const winner = await appeals.decide(actor(admin1), appeal.id, "approved", "evidence verified");
    expect(await codeOf(appeals.decide(actor(admin2), appeal.id, "rejected", "insufficient"))).toBe(
      "APPEAL_STATE_CONFLICT"
    );

    const final = await ds.getRepository(IssuerSuspensionAppeal).findOneByOrFail({ id: appeal.id });
    const user = await ds.getRepository(User).findOneByOrFail({ id: seller.id });
    expect(final.status).toBe(winner.status);
    expect(user.isSuspended).toBe(false);

    const { audit } = await appeals.history(seller.id);
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(["appeal_submitted", "appeal_under_review", `appeal_${final.status}`])
    );
    expect(notifications.createNotification).toHaveBeenCalledTimes(3);
  });
});

describe("#894 payout address allowlist", () => {
  const policy = { requiredApprovals: 2, pendingTtlMs: 60_000, enforce: true };

  it("requires the approval threshold and binds payouts to the approved version", async () => {
    const svc = new PayoutAddressService(ds, policy, silent);
    const [admin1, admin2] = [await makeUser(UserType.ADMIN), await makeUser(UserType.ADMIN)];
    const investor = await makeUser(UserType.INVESTOR);
    const snap = await snapshot("CPAY", "cycle-1", investor.stellarAddress);
    const claims = new PayoutClaimsService(ds, { requireApprovedPayoutAddress: true });

    const v1 = await svc.request(actor(investor), wallet());
    expect(await codeOf(svc.request(actor(investor), wallet()))).toBe("PAYOUT_ADDRESS_PENDING");
    expect(await codeOf(svc.approve(actor(investor), v1.id))).toBe("SELF_APPROVAL");
    await svc.approve(actor(admin1), v1.id);
    expect(await codeOf(svc.approve(actor(admin1), v1.id))).toBe("DUPLICATE_APPROVAL");

    expect(await codeOf(claims.requestDividend(investor.stellarAddress, snap.id, 1))).toBe(
      "PAYOUT_ADDRESS_NOT_APPROVED"
    );

    expect((await svc.approve(actor(admin2), v1.id)).status).toBe("approved");
    const attempt = await claims.requestDividend(investor.stellarAddress, snap.id, 1);
    expect([attempt.payoutAddressId, attempt.payoutAddress, attempt.payoutAddressVersion]).toEqual([
      v1.id,
      v1.address,
      1,
    ]);
  });

  it("rotation revokes the previous version and is audited; late approvals cannot alter it", async () => {
    const svc = new PayoutAddressService(ds, { ...policy, requiredApprovals: 1 }, silent);
    const [admin1, admin2] = [await makeUser(UserType.ADMIN), await makeUser(UserType.ADMIN)];
    const issuer = await makeUser(UserType.SELLER);

    const v1 = await svc.request(actor(issuer), wallet());
    await svc.approve(actor(admin1), v1.id);
    const v2 = await svc.request(actor(issuer), wallet());
    await svc.approve(actor(admin1), v2.id);
    expect(await codeOf(svc.approve(actor(admin2), v2.id))).toBe("PAYOUT_ADDRESS_NOT_PENDING");

    const versions = await svc.list(issuer.stellarAddress);
    expect(versions.map((v) => [v.version, v.status])).toEqual([
      [2, "approved"],
      [1, "revoked"],
    ]);
    const audit = await ds.getRepository(UserAuditLog).findBy({ targetUserId: issuer.id });
    expect(audit.map((a) => a.action).sort()).toEqual(
      [
        "payout_address_approved",
        "payout_address_approved",
        "payout_address_requested",
        "payout_address_requested",
        "payout_address_revoked",
      ].sort()
    );
  });

  it("expires pending versions and refuses revoked ones", async () => {
    let now = new Date("2026-01-01T00:00:00Z");
    const svc = new PayoutAddressService(ds, policy, silent, () => now);
    const admin = await makeUser(UserType.ADMIN);
    const investor = await makeUser(UserType.INVESTOR);
    const v1 = await svc.request(actor(investor), wallet());
    now = new Date(now.getTime() + 61_000);
    expect(await codeOf(svc.approve(actor(admin), v1.id))).toBe("PAYOUT_ADDRESS_EXPIRED");
    expect((await svc.list(investor.stellarAddress))[0].status).toBe("expired");

    const v2 = await svc.request(actor(investor), wallet());
    await svc.revoke(actor(admin), v2.id, "fraud signal");
    expect(await codeOf(svc.approve(actor(admin), v2.id))).toBe("PAYOUT_ADDRESS_NOT_PENDING");
    expect(await codeOf(svc.request(actor(admin), wallet()))).toBe("FORBIDDEN");
    expect(await codeOf(svc.request(actor(investor), "not-an-address"))).toBe("INVALID_ADDRESS");
  });

  it("resolves payout destinations to the approved version only when enforced", async () => {
    const svc = new PayoutAddressService(ds, { ...policy, requiredApprovals: 1 }, silent);
    const admin = await makeUser(UserType.ADMIN);
    const investor = await makeUser(UserType.INVESTOR);
    const resolve = (enforce: boolean) =>
      ds.transaction((m) => resolvePayoutDestination(m, investor.stellarAddress, enforce));

    expect(await resolve(false)).toEqual({
      address: investor.stellarAddress,
      payoutAddressId: null,
      payoutAddressVersion: null,
    });
    expect(await codeOf(resolve(true))).toBe("PAYOUT_ADDRESS_NOT_APPROVED");
    const v1 = await svc.request(actor(investor), wallet());
    await svc.approve(actor(admin), v1.id);
    expect(await resolve(true)).toEqual({
      address: v1.address,
      payoutAddressId: v1.id,
      payoutAddressVersion: 1,
    });
  });

  it("reads policy from the environment", () => {
    expect(getPayoutAddressPolicy({})).toEqual({
      requiredApprovals: 2,
      pendingTtlMs: 72 * 3_600_000,
      enforce: false,
    });
    expect(() => getPayoutAddressPolicy({ PAYOUT_ADDRESS_REQUIRED_APPROVALS: "0" })).toThrow();
  });
});

describe("governance route authorization (all roles)", () => {
  let users: Record<"admin" | "seller" | "investor" | "suspendedSeller", User>;
  let app: express.Express;

  beforeAll(async () => {
    users = {
      admin: await makeUser(UserType.ADMIN),
      seller: await makeUser(UserType.SELLER),
      investor: await makeUser(UserType.INVESTOR),
      suspendedSeller: await makeUser(UserType.SELLER, { isSuspended: true }),
    };
    const authService = {
      getCurrentUser: async (token: string) => {
        const { sub } = jwt.decode(token) as { sub: string };
        return ds.getRepository(User).findOneByOrFail({ id: sub });
      },
    } as unknown as AuthService;
    const appealService = new IssuerSuspensionAppealService(ds, undefined, silent);
    const payoutAddressService = new PayoutAddressService(
      ds,
      { requiredApprovals: 1, pendingTtlMs: 60_000, enforce: false },
      silent
    );
    app = express();
    app.use(express.json());
    app.use("/appeals", createSuspensionAppealRouter(appealService, authService));
    app.use("/payout-addresses", createPayoutAddressRouter(payoutAddressService, authService));
    app.use(
      "/admin/governance",
      createAdminGovernanceRouter({
        dataSource: ds,
        authService,
        freezeService: new DividendCycleFreezeService(ds, silent),
        appealService,
        payoutAddressService,
      })
    );
    app.use(createErrorMiddleware(silent));
  });

  const bearer = (u: User) => `Bearer ${jwt.sign({ sub: u.id }, "test")}`;

  it("admin endpoints reject anonymous and non-admin callers", async () => {
    const path = "/admin/governance/suspension-appeals";
    expect((await request(app).get(path)).status).toBe(401);
    for (const role of ["seller", "investor", "suspendedSeller"] as const) {
      expect((await request(app).get(path).set("Authorization", bearer(users[role]))).status).toBe(
        403
      );
    }
    expect((await request(app).get(path).set("Authorization", bearer(users.admin))).status).toBe(
      200
    );
  });

  it("suspended issuers reach the appeal route; an admin decides it", async () => {
    const submit = await request(app)
      .post("/appeals")
      .set("Authorization", bearer(users.suspendedSeller))
      .send({ reason: "please review", evidence: "doc-1" });
    expect(submit.status).toBe(201);
    const investorSubmit = await request(app)
      .post("/appeals")
      .set("Authorization", bearer(users.investor))
      .send({ reason: "r", evidence: "e" });
    expect(investorSubmit.status).toBe(403);

    const sellerDecides = await request(app)
      .post(`/admin/governance/suspension-appeals/${submit.body.data.id}/decision`)
      .set("Authorization", bearer(users.seller))
      .send({ decision: "approved", reason: "x" });
    expect(sellerDecides.status).toBe(403);

    const decision = await request(app)
      .post(`/admin/governance/suspension-appeals/${submit.body.data.id}/decision`)
      .set("Authorization", bearer(users.admin))
      .send({ decision: "approved", reason: "verified" });
    expect(decision.status).toBe(200);
    expect(decision.body.data.status).toBe("approved");
  });

  it("issuers and investors request addresses; only admins approve", async () => {
    const created = await request(app)
      .post("/payout-addresses")
      .set("Authorization", bearer(users.investor))
      .send({ address: wallet() });
    expect(created.status).toBe(201);
    const sellerCreate = await request(app)
      .post("/payout-addresses")
      .set("Authorization", bearer(users.seller))
      .send({ address: wallet() });
    expect(sellerCreate.status).toBe(201);
    const adminCreate = await request(app)
      .post("/payout-addresses")
      .set("Authorization", bearer(users.admin))
      .send({ address: wallet() });
    expect(adminCreate.status).toBe(403);

    const path = `/admin/governance/payout-addresses/${created.body.data.id}/approve`;
    expect((await request(app).post(path).set("Authorization", bearer(users.seller))).status).toBe(
      403
    );
    const approved = await request(app).post(path).set("Authorization", bearer(users.admin));
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("approved");
  });
});

describe("#891 appeal reachability through the real suspension guard", () => {
  it("a suspended seller can appeal but is still refused elsewhere", async () => {
    const seller = await makeUser(UserType.SELLER, { isSuspended: true });
    const authService = {
      getCurrentUser: async (token: string) => {
        const { sub } = jwt.decode(token) as { sub: string };
        return ds.getRepository(User).findOneByOrFail({ id: sub });
      },
    } as unknown as AuthService;
    // Same mount order as createApp: appeals ahead of the suspended-wallet
    // guard, every other /api/v1 router behind it.
    const app = express();
    app.use(express.json());
    app.use(
      "/api/v1/suspension-appeals",
      createSuspensionAppealRouter(
        new IssuerSuspensionAppealService(ds, undefined, silent),
        authService
      )
    );
    app.use(
      "/api/v1",
      createSuspendedWalletGuard(
        async (address) =>
          (await ds.getRepository(User).findOneBy({ stellarAddress: address }))?.isSuspended ===
          true,
        silent
      )
    );
    app.get("/api/v1/notifications", createAuthMiddleware(authService), (_req, res) => {
      res.json({ success: true });
    });
    app.use(createErrorMiddleware(silent));
    const token = `Bearer ${jwt.sign({ sub: seller.id, stellarAddress: seller.stellarAddress }, "test")}`;

    const appeal = await request(app)
      .post("/api/v1/suspension-appeals")
      .set("Authorization", token)
      .send({ reason: "please review", evidence: "doc-1" });
    expect(appeal.status).toBe(201);

    const elsewhere = await request(app).get("/api/v1/notifications").set("Authorization", token);
    expect(elsewhere.status).toBe(403);
    expect(elsewhere.body.error?.code ?? elsewhere.body.code).toBe("ACCOUNT_SUSPENDED");
  });
});
