import "reflect-metadata";
import { Keypair } from "@stellar/stellar-sdk";
import type { DataSource } from "typeorm";

import { closeReliabilityDatabase, reliabilityDatabase } from "../helpers/postgres-reliability";
import { User } from "../../src/models/User.model";
import { DividendSnapshot } from "../../src/models/DividendSnapshot.model";
import { IssuerSuspensionAppeal } from "../../src/models/IssuerSuspensionAppeal.model";
import { DividendCycleFreezeService } from "../../src/services/dividend-cycle-freeze.service";
import { IssuerSuspensionAppealService } from "../../src/services/issuer-suspension-appeal.service";
import { PayoutAddressService } from "../../src/services/payout-address.service";
import { PayoutClaimsService } from "../../src/services/payout-claims.service";
import type { AppLogger } from "../../src/observability/logger";
import { KYCStatus, UserType } from "../../src/types/enums";

/** Issues #891, #894, #898 — real row locks: concurrent transitions settle to one outcome. */
const pgDescribe = process.env.DATABASE_URL ? describe : describe.skip;
jest.setTimeout(120_000);

const silent: AppLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silent,
};

pgDescribe("governance concurrency (postgres)", () => {
  let ds: DataSource;

  beforeAll(async () => {
    ds = await reliabilityDatabase();
  });

  afterAll(async () => {
    if (ds) await closeReliabilityDatabase(ds);
  });

  const makeUser = (userType: UserType, isSuspended = false) =>
    ds.getRepository(User).save(
      ds.getRepository(User).create({
        stellarAddress: Keypair.random().publicKey(),
        userType,
        kycStatus: KYCStatus.APPROVED,
        isKycVerified: true,
        isSuspended,
      })
    );
  const actor = (u: User) => ({ id: u.id, stellarAddress: u.stellarAddress, userType: u.userType });

  it("concurrent appeal decisions produce one outcome", async () => {
    const svc = new IssuerSuspensionAppealService(ds, undefined, silent);
    const [a1, a2] = [await makeUser(UserType.ADMIN), await makeUser(UserType.ADMIN)];
    const seller = await makeUser(UserType.SELLER, true);
    const appeal = await svc.submit(seller.id, { reason: "r", evidence: "e" });

    const results = await Promise.allSettled([
      svc.decide(actor(a1), appeal.id, "approved", "ok"),
      svc.decide(actor(a2), appeal.id, "rejected", "no"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const final = await ds.getRepository(IssuerSuspensionAppeal).findOneByOrFail({ id: appeal.id });
    const user = await ds.getRepository(User).findOneByOrFail({ id: seller.id });
    expect(user.isSuspended).toBe(final.status === "rejected");
  });

  it("concurrent payout address approvals settle once", async () => {
    const svc = new PayoutAddressService(
      ds,
      { requiredApprovals: 2, pendingTtlMs: 60_000, enforce: true },
      silent
    );
    const admins = await Promise.all([1, 2, 3].map(() => makeUser(UserType.ADMIN)));
    const investor = await makeUser(UserType.INVESTOR);
    const v1 = await svc.request(actor(investor), Keypair.random().publicKey());

    await Promise.allSettled(admins.map((a) => svc.approve(actor(a), v1.id)));
    const [row] = await svc.list(investor.stellarAddress);
    expect(row.status).toBe("approved");
    expect(row.approvals).toHaveLength(2);
  });

  it("a claim racing a freeze either lands before it or is refused", async () => {
    const admin = await makeUser(UserType.ADMIN);
    const holder = Keypair.random().publicKey();
    const snap = await ds.getRepository(DividendSnapshot).save(
      ds.getRepository(DividendSnapshot).create({
        contractId: "CRACE",
        cycleId: "cycle-1",
        revision: 1,
        issuerWallet: Keypair.random().publicKey(),
        snapshotHash: "h".repeat(64),
        allocations: [{ allocationId: "a1", wallet: holder, amount: "5.0000" }],
        totalAmount: "5.0000",
        contractTotal: "5.0000",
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
    const [freeze, claim] = await Promise.allSettled([
      new DividendCycleFreezeService(ds, silent).freeze(actor(admin), "CRACE", "cycle-1", "review"),
      new PayoutClaimsService(ds).requestDividend(holder, snap.id, 1),
    ]);
    expect(freeze.status).toBe("fulfilled");
    if (claim.status === "rejected") {
      expect((claim.reason as { code?: string }).code).toBe("CYCLE_FROZEN");
    }
  });
});
