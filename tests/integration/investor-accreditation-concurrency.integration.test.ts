import "reflect-metadata";
import { DataSource, Repository } from "typeorm";
import {
  AccreditationStatus,
  AccreditationTier,
  InvestorAccreditation,
} from "../../src/models/InvestorAccreditation.model";
import { InvestorAccreditationService } from "../../src/services/investor-accreditation.service";

const databaseUrl = process.env.DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

describeWithDatabase("Investor accreditation initialization concurrency (issue #745)", () => {
  let dataSource: DataSource;
  let repo: Repository<InvestorAccreditation>;
  let service: InvestorAccreditationService;

  beforeAll(async () => {
    dataSource = new DataSource({
      type: "postgres",
      url: databaseUrl,
      entities: [InvestorAccreditation],
      synchronize: true,
      dropSchema: true,
      logging: false,
      extra: { max: 20 },
    });
    await dataSource.initialize();
    repo = dataSource.getRepository(InvestorAccreditation);
    service = new InvestorAccreditationService(
      repo,
      {} as never
    );
  }, 60_000);

  afterAll(async () => {
    if (dataSource?.isInitialized) await dataSource.destroy();
  });

  it("returns the single persisted row to concurrent first reads", async () => {
    const wallet = "GACCREDITATIONRACE000000000000000000000000000000000001";
    const results = await Promise.all(Array.from({ length: 12 }, () => service.getAccreditation(wallet)));

    expect(new Set(results.map((row) => row.id)).size).toBe(1);
    expect(results.every((row) => row.tier === AccreditationTier.UNACCREDITED)).toBe(true);
    expect(await repo.count({ where: { walletAddress: wallet } })).toBe(1);
  });

  it("rereads an admin upgrade that wins between the initial lookup and default insert", async () => {
    const wallet = "GACCREDITATIONADMINRACE0000000000000000000000000000001";
    let releaseLookup!: () => void;
    let lookupReached!: () => void;
    const lookupReachedPromise = new Promise<void>((resolve) => (lookupReached = resolve));
    const lookupGate = new Promise<void>((resolve) => (releaseLookup = resolve));
    const originalFindOne = Repository.prototype.findOne;
    const findOneSpy = jest
      .spyOn(Repository.prototype, "findOne")
      .mockImplementation(async function (
        this: Repository<InvestorAccreditation>,
        options
      ) {
        const row = await originalFindOne.call(this, options);
        if (
          this.metadata.target === InvestorAccreditation &&
          !row &&
          (options as { where?: { walletAddress?: string } }).where?.walletAddress === wallet
        ) {
          lookupReached();
          await lookupGate;
        }
        return row;
      });

    try {
      const lookup = service.getAccreditation(wallet);
      await lookupReachedPromise;
      const verifiedAt = new Date("2026-12-18T12:00:00.000Z");
      const updateService = new InvestorAccreditationService(
        repo,
        {} as never,
        undefined,
        undefined,
        () => verifiedAt
      );
      await updateService.updateAccreditation(
        wallet,
        AccreditationTier.QUALIFIED,
        "admin-review",
        new Date("2027-12-18T12:00:00.000Z")
      );
      releaseLookup();

      const initialized = await lookup;
      const stored = await repo.findOneByOrFail({ walletAddress: wallet });
      expect(initialized.id).toBe(stored.id);
      expect(stored.tier).toBe(AccreditationTier.QUALIFIED);
      expect(stored.status).toBe(AccreditationStatus.ACTIVE);
      expect(stored.verificationDate?.toISOString()).toBe(verifiedAt.toISOString());
      expect(stored.verificationSource).toBe("admin-review");
      expect(await repo.count({ where: { walletAddress: wallet } })).toBe(1);

      const beforeRead = stored.verificationDate?.toISOString();
      await service.getAccreditation(wallet);
      const afterRead = (await repo.findOneByOrFail({ walletAddress: wallet })).verificationDate?.toISOString();
      expect(afterRead).toBe(beforeRead);
    } finally {
      releaseLookup();
      findOneSpy.mockRestore();
    }
  });
});
