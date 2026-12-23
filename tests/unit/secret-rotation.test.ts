import {
  assertNoPlaceholderSecrets,
  getSecretRotationStatuses,
} from "../../src/config/secret-rotation";

describe("secret rotation configuration", () => {
  const now = new Date("2026-12-17T00:00:00.000Z");

  it("rejects known placeholder credentials without including their values in the error", () => {
    expect(() =>
      assertNoPlaceholderSecrets({
        JWT_SECRET: "your-super-secret-jwt-key",
        IPFS_JWT: "real-token",
      } as NodeJS.ProcessEnv)
    ).toThrow("Placeholder credentials are not allowed: JWT_SECRET.");
  });

  it("reports secret age and source class without returning secret values", () => {
    const statuses = getSecretRotationStatuses(
      {
        JWT_SECRET: "real-secret-value",
        JWT_SECRET_ROTATED_AT: "2026-09-18T00:00:00.000Z",
        IPFS_JWT: "another-secret-value",
      } as NodeJS.ProcessEnv,
      90,
      now
    );

    expect(statuses).toEqual([
      {
        secretName: "JWT_SECRET",
        sourceClass: "environment",
        secretClass: "authentication",
        ageDays: 90,
        state: "stale",
      },
      {
        secretName: "IPFS_JWT",
        sourceClass: "environment",
        secretClass: "integration",
        ageDays: null,
        state: "unknown",
      },
    ]);
    expect(JSON.stringify(statuses)).not.toContain("real-secret-value");
    expect(JSON.stringify(statuses)).not.toContain("another-secret-value");
  });

  it("rejects invalid rotation timestamps without disclosing secret values", () => {
    expect(() =>
      getSecretRotationStatuses(
        {
          JWT_SECRET: "real-secret-value",
          JWT_SECRET_ROTATED_AT: "not-a-date",
        } as NodeJS.ProcessEnv,
        90,
        now
      )
    ).toThrow("JWT_SECRET_ROTATED_AT must be an ISO-8601 timestamp.");
  });
});
