import { getConfig } from "../../src/config/env";

describe("KYC webhook key rotation configuration", () => {
  const originalEnvironment = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnvironment,
      PORT: "3000",
      JWT_SECRET: "test-jwt-secret",
      IPFS_API_URL: "https://ipfs.example.test",
      IPFS_JWT: "test-ipfs-token",
      KYC_WEBHOOK_SECRET: "current-secret-material",
      KYC_WEBHOOK_KEY_ID: "kyc-current",
      KYC_WEBHOOK_PREVIOUS_SECRET: "",
      KYC_WEBHOOK_PREVIOUS_KEY_ID: "",
      KYC_WEBHOOK_PREVIOUS_EXPIRES_AT: "",
    };
  });

  afterEach(() => {
    process.env = originalEnvironment;
  });

  it("loads the current key and its identifier", () => {
    const config = getConfig();

    expect(config.kyc).toMatchObject({
      webhookSecret: "current-secret-material",
      webhookKeyId: "kyc-current",
      webhookPreviousSecret: undefined,
      webhookPreviousKeyId: undefined,
      webhookPreviousSecretExpiresAt: undefined,
    });
  });

  it("requires the previous secret, key ID, and expiration as one configuration", () => {
    process.env.KYC_WEBHOOK_PREVIOUS_SECRET = "previous-secret-material";
    process.env.KYC_WEBHOOK_PREVIOUS_KEY_ID = "kyc-previous";

    expect(() => getConfig()).toThrow(
      "KYC_WEBHOOK_PREVIOUS_SECRET, KYC_WEBHOOK_PREVIOUS_KEY_ID, and KYC_WEBHOOK_PREVIOUS_EXPIRES_AT must be configured together."
    );
  });

  it("loads overlap metadata without altering the key material", () => {
    process.env.KYC_WEBHOOK_PREVIOUS_SECRET = " previous-secret-material ";
    process.env.KYC_WEBHOOK_PREVIOUS_KEY_ID = "kyc-previous";
    process.env.KYC_WEBHOOK_PREVIOUS_EXPIRES_AT = "2026-12-19T12:00:00.000Z";

    expect(getConfig().kyc).toMatchObject({
      webhookPreviousSecret: " previous-secret-material ",
      webhookPreviousKeyId: "kyc-previous",
      webhookPreviousSecretExpiresAt: "2026-12-19T12:00:00.000Z",
    });
  });

  it("rejects duplicate key IDs and malformed expiration metadata", () => {
    process.env.KYC_WEBHOOK_PREVIOUS_SECRET = "previous-secret-material";
    process.env.KYC_WEBHOOK_PREVIOUS_KEY_ID = "kyc-current";
    process.env.KYC_WEBHOOK_PREVIOUS_EXPIRES_AT = "2026-12-19T12:00:00.000Z";
    expect(() => getConfig()).toThrow(
      "KYC webhook current and previous key IDs must be different."
    );

    process.env.KYC_WEBHOOK_PREVIOUS_KEY_ID = "kyc-previous";
    process.env.KYC_WEBHOOK_PREVIOUS_EXPIRES_AT = "not-a-date";
    expect(() => getConfig()).toThrow(
      "KYC_WEBHOOK_PREVIOUS_EXPIRES_AT must be a valid ISO 8601 date."
    );
  });
});
