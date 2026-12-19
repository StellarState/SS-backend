import { AddSubscriptionGracePeriods1797610000000 } from "../../src/migrations/1797610000000-AddSubscriptionGracePeriods";

/** Issue #896 — key_subscriptions lifecycle columns and their invariants. */
describe("AddSubscriptionGracePeriods1797610000000", () => {
  function runner() {
    const calls: string[] = [];
    const query = jest.fn(async (sql: string) => {
      calls.push(sql);
      return undefined;
    });
    return { queryRunner: { query } as never, calls };
  }

  it("adds the lifecycle columns with safe defaults", async () => {
    const { queryRunner, calls } = runner();
    await new AddSubscriptionGracePeriods1797610000000().up(queryRunner);
    const sql = calls.join("\n");

    expect(sql).toMatch(
      /ADD COLUMN "subscription_type" character varying\(64\) NOT NULL DEFAULT 'default'/
    );
    expect(sql).toMatch(/ADD COLUMN "status" character varying\(16\) NOT NULL DEFAULT 'active'/);
    expect(sql).toMatch(/ADD COLUMN "grace_ends_at" TIMESTAMPTZ/);
    expect(sql).toMatch(/ADD COLUMN "expired_at" TIMESTAMPTZ/);
    expect(sql).toMatch(/ADD COLUMN "status_changed_at" TIMESTAMPTZ/);
  });

  it("backfills inactive rows as expired before the invariants are enforced", async () => {
    const { queryRunner, calls } = runner();
    await new AddSubscriptionGracePeriods1797610000000().up(queryRunner);

    const backfill = calls.findIndex((sql) => /SET "status" = 'expired'/.test(sql));
    const constraints = calls.findIndex((sql) => /CHK_key_subscriptions_status_access/.test(sql));
    expect(calls[backfill]).toMatch(/WHERE "is_active" = false/);
    expect(backfill).toBeGreaterThan(-1);
    expect(backfill).toBeLessThan(constraints);
  });

  it("keeps status and access in agreement at the database level", async () => {
    const { queryRunner, calls } = runner();
    await new AddSubscriptionGracePeriods1797610000000().up(queryRunner);
    const sql = calls.join("\n");

    expect(sql).toMatch(/CHECK \("status" IN \('active', 'grace', 'expired'\)\)/);
    expect(sql).toMatch(/CHECK \(\("status" = 'expired'\) = \("is_active" = false\)\)/);
    expect(sql).toMatch(/CHECK \("status" <> 'grace' OR "grace_ends_at" IS NOT NULL\)/);
    expect(sql).toMatch(/CREATE INDEX "idx_key_subscriptions_status_expiry"/);
    expect(sql).toMatch(/CREATE INDEX "idx_key_subscriptions_status_grace_ends"/);
  });

  it("reverts every column, constraint and index", async () => {
    const { queryRunner, calls } = runner();
    await new AddSubscriptionGracePeriods1797610000000().down(queryRunner);
    const sql = calls.join("\n");

    for (const column of [
      "subscription_type",
      "status",
      "grace_ends_at",
      "expired_at",
      "status_changed_at",
    ]) {
      expect(sql).toContain(`DROP COLUMN "${column}"`);
    }
    for (const name of [
      "CHK_key_subscriptions_status",
      "CHK_key_subscriptions_status_access",
      "CHK_key_subscriptions_grace_ends",
    ]) {
      expect(sql).toContain(`DROP CONSTRAINT IF EXISTS "${name}"`);
    }
    expect(sql).toContain('DROP INDEX IF EXISTS "idx_key_subscriptions_status_expiry"');
    expect(sql).toContain('DROP INDEX IF EXISTS "idx_key_subscriptions_status_grace_ends"');
  });
});
