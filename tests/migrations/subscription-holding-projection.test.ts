import { AddSubscriptionHoldingProjection1797620000000 } from "../../src/migrations/1797620000000-AddSubscriptionHoldingProjection";

/** Issue #895 — the holding position each stored balance came from. */
describe("AddSubscriptionHoldingProjection1797620000000", () => {
  function runner() {
    const calls: string[] = [];
    const query = jest.fn(async (sql: string) => {
      calls.push(sql);
      return undefined;
    });
    return { queryRunner: { query } as never, calls };
  }

  it("adds the holding position columns and keeps them paired", async () => {
    const { queryRunner, calls } = runner();
    await new AddSubscriptionHoldingProjection1797620000000().up(queryRunner);
    const sql = calls.join("\n");

    expect(sql).toMatch(/ADD COLUMN "holding_ledger" integer/);
    expect(sql).toMatch(/ADD COLUMN "holding_event_id" character varying\(128\)/);
    expect(sql).toMatch(/ADD COLUMN "holding_updated_at" TIMESTAMPTZ/);
    expect(sql).toMatch(
      /CHECK \(\("holding_ledger" IS NULL\) = \("holding_event_id" IS NULL\)\)/
    );
  });

  it("reverts the columns and the constraint", async () => {
    const { queryRunner, calls } = runner();
    await new AddSubscriptionHoldingProjection1797620000000().down(queryRunner);
    const sql = calls.join("\n");

    expect(sql).toContain('DROP CONSTRAINT IF EXISTS "CHK_key_subscriptions_holding_position"');
    for (const column of ["holding_ledger", "holding_event_id", "holding_updated_at"]) {
      expect(sql).toContain(`DROP COLUMN "${column}"`);
    }
  });
});
