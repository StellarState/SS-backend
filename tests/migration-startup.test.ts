import { ensureDatabaseReady } from "../src/config/migration-startup";
import * as preflightModule from "../src/config/migration-preflight";

function fakeDataSource(overrides?: Partial<{ isInitialized: boolean; synchronize: boolean }>) {
  return {
    isInitialized: overrides?.isInitialized ?? true,
    options: { synchronize: overrides?.synchronize ?? false },
    initialize: jest.fn().mockResolvedValue(undefined),
    runMigrations: jest.fn(),
  } as unknown as import("typeorm").DataSource;
}

describe("ensureDatabaseReady — privilege separation (#1006)", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("returns immediately when synchronize is enabled, without running preflight", async () => {
    const dataSource = fakeDataSource({ synchronize: true });
    const preflightSpy = jest.spyOn(preflightModule, "runPreflight");

    await ensureDatabaseReady(dataSource);

    expect(preflightSpy).not.toHaveBeenCalled();
  });

  it("returns without migrating when there are no pending migrations", async () => {
    const dataSource = fakeDataSource();
    jest.spyOn(preflightModule, "runPreflight").mockResolvedValue({
      ok: true,
      checks: [],
      pending: [],
    });

    await ensureDatabaseReady(dataSource);

    expect(
      (dataSource as unknown as { runMigrations: jest.Mock }).runMigrations
    ).not.toHaveBeenCalled();
  });

  it("refuses to auto-migrate pending migrations by default, with an actionable error", async () => {
    const dataSource = fakeDataSource();
    jest.spyOn(preflightModule, "runPreflight").mockResolvedValue({
      ok: true,
      checks: [],
      pending: ["1700000000000-AddFoo"],
    });

    await expect(ensureDatabaseReady(dataSource)).rejects.toThrow(
      /does not apply migrations itself/
    );
    expect(
      (dataSource as unknown as { runMigrations: jest.Mock }).runMigrations
    ).not.toHaveBeenCalled();
  });

  it("applies pending migrations only when allowAutoMigrate is explicitly set", async () => {
    const dataSource = fakeDataSource();
    (dataSource as unknown as { runMigrations: jest.Mock }).runMigrations.mockResolvedValue([
      { name: "1700000000000-AddFoo" },
    ]);
    jest.spyOn(preflightModule, "runPreflight").mockResolvedValue({
      ok: true,
      checks: [],
      pending: ["1700000000000-AddFoo"],
    });

    await ensureDatabaseReady(dataSource, { allowAutoMigrate: true });

    expect(
      (dataSource as unknown as { runMigrations: jest.Mock }).runMigrations
    ).toHaveBeenCalledTimes(1);
  });

  it("reports an insufficient-privilege (42501) migration failure actionably", async () => {
    const dataSource = fakeDataSource();
    (dataSource as unknown as { runMigrations: jest.Mock }).runMigrations.mockRejectedValue(
      Object.assign(new Error("permission denied for schema public"), { code: "42501" })
    );
    jest.spyOn(preflightModule, "runPreflight").mockResolvedValue({
      ok: true,
      checks: [],
      pending: ["1700000000000-AddFoo"],
    });

    await expect(ensureDatabaseReady(dataSource, { allowAutoMigrate: true })).rejects.toThrow(
      /insufficient privilege \(42501\).*MIGRATION_DATABASE_URL/s
    );
  });

  it("surfaces a non-privilege migration failure with its original reason", async () => {
    const dataSource = fakeDataSource();
    (dataSource as unknown as { runMigrations: jest.Mock }).runMigrations.mockRejectedValue(
      new Error("syntax error near FOO")
    );
    jest.spyOn(preflightModule, "runPreflight").mockResolvedValue({
      ok: true,
      checks: [],
      pending: ["1700000000000-AddFoo"],
    });

    await expect(ensureDatabaseReady(dataSource, { allowAutoMigrate: true })).rejects.toThrow(
      /Migration run failed: syntax error near FOO/
    );
  });

  it("still refuses to start when preflight itself reports failures", async () => {
    const dataSource = fakeDataSource();
    jest.spyOn(preflightModule, "runPreflight").mockResolvedValue({
      ok: false,
      checks: [
        { name: "database_reachable", ok: false, message: "Database is unreachable: timeout" },
      ],
      pending: [],
    });

    await expect(ensureDatabaseReady(dataSource)).rejects.toThrow(/Migration preflight failed/);
  });
});
