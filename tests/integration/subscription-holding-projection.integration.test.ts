import "reflect-metadata";
import { DataSource } from "typeorm";

import { KeySubscription } from "../../src/models/KeySubscription.model";
import { CreateKeySubscriptionsTable1755000000000 } from "../../src/migrations/1755000000000-CreateKeySubscriptionsTable";
import { AddSubscriptionGracePeriods1797610000000 } from "../../src/migrations/1797610000000-AddSubscriptionGracePeriods";
import { AddSubscriptionHoldingProjection1797620000000 } from "../../src/migrations/1797620000000-AddSubscriptionHoldingProjection";
import { SubscriptionHoldingProjection } from "../../src/services/subscription-holding-projection.service";
import type { AppLogger } from "../../src/observability/logger";
import type { DecodedSorobanEvent } from "../../src/types/soroban.types";

/**
 * Issue #895 on real PostgreSQL (set DATABASE_URL; skipped without it, like
 * the other integration suites): holding updates committing concurrently on
 * separate pooled connections converge on the newest one, and the database
 * rejects a half-written holding position.
 */
const databaseUrl = process.env.DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
} as unknown as AppLogger;

const WALLET = "GALICE0000000000000000000000000000000000000000000000000000AA";
const KEY = "CKEYGATED00000000000000000000000000000000000000000000000000AA";

describeWithDatabase("subscription holding projection on PostgreSQL (issue #895)", () => {
  const SCHEMA = "subscription_holding_it";
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = new DataSource({
      type: "postgres",
      url: databaseUrl,
      schema: SCHEMA,
      entities: [KeySubscription],
      synchronize: false,
      logging: false,
      extra: { options: `-c search_path=${SCHEMA},public`, max: 10 },
    });
    await dataSource.initialize();
    await dataSource.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await dataSource.query(`CREATE SCHEMA "${SCHEMA}"`);
    const runner = dataSource.createQueryRunner();
    try {
      await new CreateKeySubscriptionsTable1755000000000().up(runner);
      await new AddSubscriptionGracePeriods1797610000000().up(runner);
      await new AddSubscriptionHoldingProjection1797620000000().up(runner);
    } finally {
      await runner.release();
    }
  }, 60_000);

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await dataSource.destroy();
    }
  });

  beforeEach(async () => {
    await dataSource.query(`DELETE FROM "key_subscriptions"`);
    await dataSource.query(
      `INSERT INTO "key_subscriptions" ("wallet", "key_id", "min_holding", "current_balance") VALUES ($1, $2, 10, 0)`,
      [WALLET, KEY]
    );
  });

  const event = (n: number): DecodedSorobanEvent => ({
    id: `${String(1000 + n).padStart(10, "0")}-0000000001`,
    contractId: KEY,
    ledger: 1000 + n,
    ledgerClosedAt: new Date().toISOString(),
    txHash: `tx-${n}`,
    topic: "holding_changed",
    topics: [],
    data: { wallet: WALLET, key_id: KEY, balance: String(n * 10) },
    inSuccessfulContractCall: true,
  });

  it.each([1, 2, 3])(
    "converges on the newest holding under concurrent commits (run %i)",
    async () => {
      const projection = new SubscriptionHoldingProjection(dataSource, { logger: silentLogger });
      const order = [7, 2, 9, 4, 1, 8, 3, 6, 5, 10].sort(() => Math.random() - 0.5);
      await Promise.all(order.map((n) => projection.project(event(n))));

      const [row] = await dataSource.query(
        `SELECT "current_balance", "holding_ledger", "holding_event_id" FROM "key_subscriptions" WHERE "wallet" = $1`,
        [WALLET]
      );
      expect(Number(row.current_balance)).toBe(100);
      expect(row.holding_ledger).toBe(1010);
      expect(row.holding_event_id).toBe(event(10).id);
    }
  );

  it("rejects a holding ledger without its event id", async () => {
    await expect(
      dataSource.query(`UPDATE "key_subscriptions" SET "holding_ledger" = 5 WHERE "wallet" = $1`, [
        WALLET,
      ])
    ).rejects.toThrow(/CHK_key_subscriptions_holding_position/);
  });
});
