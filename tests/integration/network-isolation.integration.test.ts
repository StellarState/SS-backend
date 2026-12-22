import crypto from "crypto";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { getMetadataArgsStorage } from "typeorm";
import { AuthService } from "../../src/services/auth.service";
import type {
  ChallengeRepositoryContract,
  UserRepositoryContract,
} from "../../src/services/auth.service";
import { User } from "../../src/models/User.model";
import { AuthChallenge } from "../../src/models/AuthChallenge.model";
import { Investment } from "../../src/models/Investment.model";
import { KYCStatus, UserType } from "../../src/types/enums";

/**
 * Issue #1007: database-level network-isolation integration tests.
 *
 * `AuthChallenge` is the one entity in this schema that is explicitly
 * network-scoped (`network` column, see src/models/AuthChallenge.model.ts).
 * The isolation boundary lives in AuthService.verifyChallenge, which
 * rejects a challenge whose stored `network` doesn't match the server's
 * active network, checked immediately after the DB lookup and before any
 * signature verification (src/services/auth.service.ts, "Challenge
 * network mismatch").
 *
 * This suite exercises that boundary directly against real
 * ChallengeRepositoryContract / UserRepositoryContract implementations
 * (in-memory, mirroring the production query shape) rather than mocking
 * AuthService's own methods, so it proves the actual lookup-then-check
 * code path, not just that a stub was configured a certain way.
 */

interface InMemoryChallenge {
  id: string;
  stellarAddress: string;
  nonceHash: string;
  message: string;
  network: string;
  issuedAt: Date;
  expiresAt: Date;
  consumedAt: Date | null;
}

class InMemoryChallengeRepository implements ChallengeRepositoryContract {
  readonly challenges = new Map<string, InMemoryChallenge>();

  async supersedeActive(stellarAddress: string, at: Date): Promise<number> {
    let count = 0;
    for (const challenge of this.challenges.values()) {
      if (
        challenge.stellarAddress === stellarAddress &&
        !challenge.consumedAt &&
        challenge.expiresAt > at
      ) {
        challenge.consumedAt = at;
        count++;
      }
    }
    return count;
  }

  async create(input: {
    stellarAddress: string;
    nonceHash: string;
    message: string;
    network: string;
    issuedAt: Date;
    expiresAt: Date;
  }) {
    const challenge: InMemoryChallenge = {
      id: crypto.randomUUID(),
      ...input,
      consumedAt: null,
    };
    this.challenges.set(challenge.id, challenge);
    return challenge;
  }

  /** Mirrors the production query: filters by address + nonce hash only, not by network. */
  async findByAddressAndNonceHash(stellarAddress: string, nonceHash: string) {
    return (
      [...this.challenges.values()].find(
        (c) => c.stellarAddress === stellarAddress && c.nonceHash === nonceHash
      ) ?? null
    );
  }

  async consume(id: string, consumedAt: Date): Promise<boolean> {
    const challenge = this.challenges.get(id);
    if (!challenge || challenge.consumedAt) return false;
    challenge.consumedAt = consumedAt;
    return true;
  }

  async deleteExpired(before: Date): Promise<number> {
    let count = 0;
    for (const [id, challenge] of this.challenges.entries()) {
      if (challenge.expiresAt < before || (challenge.consumedAt && challenge.consumedAt < before)) {
        this.challenges.delete(id);
        count++;
      }
    }
    return count;
  }

  async countByStatus(status: "active" | "consumed" | "expired"): Promise<number> {
    const now = new Date();
    let count = 0;
    for (const challenge of this.challenges.values()) {
      if (status === "active" && !challenge.consumedAt && challenge.expiresAt > now) count++;
      if (status === "consumed" && challenge.consumedAt) count++;
      if (status === "expired" && !challenge.consumedAt && challenge.expiresAt <= now) count++;
    }
    return count;
  }
}

class InMemoryUserRepository implements UserRepositoryContract {
  readonly users = new Map<string, User>();

  async findById(id: string) {
    return this.users.get(id) ?? null;
  }

  async findByStellarAddress(stellarAddress: string) {
    return [...this.users.values()].find((u) => u.stellarAddress === stellarAddress) ?? null;
  }

  async findByEmail(email: string) {
    return [...this.users.values()].find((u) => u.email === email) ?? null;
  }

  async findAll() {
    return [...this.users.values()].filter((u) => !u.deletedAt);
  }

  async count() {
    return [...this.users.values()].filter((u) => !u.deletedAt).length;
  }

  async save(user: Partial<User>): Promise<User> {
    const now = new Date();
    const existing = user.id ? this.users.get(user.id) : undefined;
    const entity: User = {
      id: user.id ?? crypto.randomUUID(),
      stellarAddress: user.stellarAddress ?? existing?.stellarAddress ?? "",
      email: user.email ?? existing?.email ?? null,
      userType: user.userType ?? existing?.userType ?? UserType.INVESTOR,
      kycStatus: user.kycStatus ?? existing?.kycStatus ?? KYCStatus.PENDING,
      isKycVerified: user.isKycVerified ?? existing?.isKycVerified ?? false,
      isSuspended: user.isSuspended ?? existing?.isSuspended ?? false,
      suspendedAt: user.suspendedAt ?? existing?.suspendedAt ?? null,
      suspensionReason: user.suspensionReason ?? existing?.suspensionReason ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      deletedAt: user.deletedAt ?? existing?.deletedAt ?? null,
      invoices: existing?.invoices ?? [],
      investments: existing?.investments ?? [],
      transactions: existing?.transactions ?? [],
      kycVerifications: existing?.kycVerifications ?? [],
      notifications: existing?.notifications ?? [],
      kycHistory: existing?.kycHistory ?? [],
      secondaryListings: existing?.secondaryListings ?? [],
      watchlistEntries: existing?.watchlistEntries ?? [],
    } as User;
    this.users.set(entity.id, entity);
    return entity;
  }
}

const TEST_SECRET = "test-secret-key-32-bytes-long!";

function createHarness(network: "mainnet" | "testnet") {
  const challengeRepository = new InMemoryChallengeRepository();
  const userRepository = new InMemoryUserRepository();

  const authService = new AuthService({
    userRepository,
    challengeRepository,
    config: {
      jwt: { secret: TEST_SECRET, expiresIn: "1h" },
      auth: { challengeTtlMs: 60_000 },
      stellar: {
        network,
        networkPassphrase: network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET,
      },
    },
    now: () => Date.now(),
  });

  return { authService, challengeRepository, userRepository };
}

describe("Database-level network isolation (issue #1007)", () => {
  it("rejects verification of a challenge scoped to a different network, even though the lookup query itself is not network-filtered", async () => {
    const mainnetHarness = createHarness("mainnet");
    const keypair = Keypair.random();
    const publicKey = keypair.publicKey();

    // Seed a challenge directly as if it had been issued while the server was
    // configured for testnet (simulating cross-network record exposure if the
    // isolation check were ever removed or weakened).
    const nonce = crypto.randomBytes(32).toString("hex");
    await mainnetHarness.challengeRepository.create({
      stellarAddress: publicKey,
      nonceHash: crypto.createHash("sha256").update(nonce).digest("hex"),
      message: "irrelevant for this check — rejection happens before signature verification",
      network: "testnet",
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });

    const signature = keypair
      .sign(
        Buffer.from(
          "irrelevant for this check — rejection happens before signature verification",
          "utf8"
        )
      )
      .toString("base64");

    await expect(
      mainnetHarness.authService.verifyChallenge({ publicKey, nonce, signature })
    ).rejects.toMatchObject({ statusCode: 401, message: "Challenge network mismatch." });
  });

  it("allows verification of a challenge correctly scoped to the server's active network", async () => {
    const { authService } = createHarness("testnet");
    const keypair = Keypair.random();
    const publicKey = keypair.publicKey();

    const { nonce, message } = await authService.createChallenge(publicKey);
    const signature = keypair.sign(Buffer.from(message, "utf8")).toString("base64");

    const result = await authService.verifyChallenge({ publicKey, nonce, signature });

    expect(result.user.stellarAddress).toBe(publicKey);
  });

  it("isolates mainnet and testnet challenges for the same wallet address independently", async () => {
    const mainnet = createHarness("mainnet");
    const testnet = createHarness("testnet");
    const keypair = Keypair.random();
    const publicKey = keypair.publicKey();

    const mainnetChallenge = await mainnet.authService.createChallenge(publicKey);
    const testnetChallenge = await testnet.authService.createChallenge(publicKey);

    // Each server only ever sees challenges created against its own
    // repository instance, and each is stamped with its own network.
    expect(mainnetChallenge.network).toBe("mainnet");
    expect(testnetChallenge.network).toBe("testnet");

    // Cross-wiring: verifying the testnet challenge against the mainnet
    // service (as if its DB were shared/misconfigured) must still fail,
    // because the service checks the stored network, not just presence.
    await mainnet.challengeRepository.create({
      stellarAddress: publicKey,
      nonceHash: crypto.createHash("sha256").update("shared-db-simulation").digest("hex"),
      message: testnetChallenge.message,
      network: testnetChallenge.network,
      issuedAt: new Date(testnetChallenge.issuedAt),
      expiresAt: new Date(testnetChallenge.expiresAt),
    });
    const signature = keypair
      .sign(Buffer.from(testnetChallenge.message, "utf8"))
      .toString("base64");

    await expect(
      mainnet.authService.verifyChallenge({
        publicKey,
        nonce: "shared-db-simulation",
        signature,
      })
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it("documents which entities are network-scoped vs. explicitly shared across networks", () => {
    const storage = getMetadataArgsStorage();
    const columnNamesOf = (entity: new () => unknown) =>
      storage.columns.filter((c) => c.target === entity).map((c) => c.propertyName);

    // AuthChallenge is network-scoped: it carries an explicit `network` column.
    expect(columnNamesOf(AuthChallenge)).toContain("network");

    // User and Investment are shared across networks by design: a wallet's
    // identity and investment history are not partitioned per Stellar
    // network in this schema. This is an explicit assertion, not an
    // oversight — if these ever need per-network isolation, this test
    // should fail and be updated deliberately alongside the migration.
    expect(columnNamesOf(User)).not.toContain("network");
    expect(columnNamesOf(Investment)).not.toContain("network");
  });
});
