export interface PaymentVerificationConfig {
  horizonUrl: string;
  usdcAssetCode: string;
  usdcAssetIssuer: string;
  escrowPublicKey: string;
  allowedAmountDelta: string;
  retryAttempts: number;
  retryBaseDelayMs: number;
}

const DEFAULT_ALLOWED_AMOUNT_DELTA = "0.0001";
const DEFAULT_RETRY_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const PLACEHOLDER_ESCROW_CONTRACT_ID =
  "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

function normalizeEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

function requireEnv(value: string | undefined, name: string): string {
  const normalized = normalizeEnv(value);
  if (!normalized) {
    throw new Error(`${name} is required.`);
  }
  return normalized;
}

function parsePositiveInteger(
  value: string | undefined,
  fallback: number,
  name: string
): number {
  const normalized = normalizeEnv(value);
  if (!normalized) {
    return fallback;
  }

  if (!/^\d+$/.test(normalized)) {
    throw new Error(`${name} must be a positive integer.`);
  }

  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }

  return parsed;
}

function parseFeeBps(value: string | undefined): number {
  const normalized = normalizeEnv(value);
  if (!normalized) {
    return 0;
  }

  if (!/^\d+$/.test(normalized)) {
    throw new Error("PLATFORM_FEE_BPS must be an integer between 0 and 10000.");
  }

  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 10_000) {
    throw new Error("PLATFORM_FEE_BPS must be an integer between 0 and 10000.");
  }

  return parsed;
}

function parseAmountDelta(value: string | undefined): string {
  const normalized = normalizeEnv(value);
  if (!normalized) {
    return DEFAULT_ALLOWED_AMOUNT_DELTA;
  }

  if (!/^\d+(\.\d+)?$/.test(normalized)) {
    throw new Error(
      "STELLAR_VERIFY_ALLOWED_AMOUNT_DELTA must be a non-negative decimal string."
    );
  }

  return normalized;
}

export interface SorobanConfig {
  rpcUrl: string;
  networkPassphrase: string;
  escrowContractId: string;
  tokenContractId?: string;
  paymentDistributorContractId?: string;
  /** Issue #539 — gated-content contract backing subscription status reads. */
  subscriptionContractId?: string;
  platformSecretKey?: string;
  platformFeeRecipient?: string;
  platformFeeBps: number;
}

export function getSorobanConfig(): SorobanConfig {
  const isProduction = process.env.NODE_ENV === "production";

  const rpcUrl = stripTrailingSlashes(
    normalizeEnv(process.env.STELLAR_RPC_URL) ??
      normalizeEnv(process.env.SOROBAN_RPC_URL) ??
      "https://soroban-testnet.stellar.org"
  );

  const networkPassphrase =
    normalizeEnv(process.env.STELLAR_NETWORK_PASSPHRASE) ??
    "Test SDF Network ; September 2015";

  const escrowContractId =
    normalizeEnv(process.env.SOROBAN_ESCROW_CONTRACT_ID) ??
    normalizeEnv(process.env.ESCROW_CONTRACT_ID) ??
    PLACEHOLDER_ESCROW_CONTRACT_ID;

  if (isProduction && escrowContractId === PLACEHOLDER_ESCROW_CONTRACT_ID) {
    throw new Error(
      "SOROBAN_ESCROW_CONTRACT_ID must be configured in production (placeholder rejected)."
    );
  }

  const tokenContractId =
    normalizeEnv(process.env.SOROBAN_TOKEN_CONTRACT_ID) ??
    normalizeEnv(process.env.TOKEN_CONTRACT_ID);

  const paymentDistributorContractId =
    normalizeEnv(process.env.SOROBAN_PAYMENT_DISTRIBUTOR_CONTRACT_ID) ??
    normalizeEnv(process.env.PAYMENT_DISTRIBUTOR_CONTRACT_ID);

  const subscriptionContractId =
    normalizeEnv(process.env.SOROBAN_SUBSCRIPTION_CONTRACT_ID) ??
    normalizeEnv(process.env.SUBSCRIPTION_CONTRACT_ID);

  const platformSecretKey =
    normalizeEnv(process.env.STELLAR_PLATFORM_SECRET_KEY) ??
    normalizeEnv(process.env.PLATFORM_SECRET_KEY);

  const platformFeeRecipient = normalizeEnv(process.env.PLATFORM_FEE_RECIPIENT);
  const platformFeeBps = parseFeeBps(process.env.PLATFORM_FEE_BPS);

  if (platformFeeBps > 0 && !platformFeeRecipient) {
    throw new Error(
      "PLATFORM_FEE_RECIPIENT is required when PLATFORM_FEE_BPS is greater than 0."
    );
  }

  return {
    rpcUrl,
    networkPassphrase,
    escrowContractId,
    tokenContractId,
    paymentDistributorContractId,
    subscriptionContractId,
    platformSecretKey,
    platformFeeRecipient,
    platformFeeBps,
  };
}

export function getPaymentVerificationConfig(): PaymentVerificationConfig {
  return {
    horizonUrl: stripTrailingSlashes(
      requireEnv(process.env.STELLAR_HORIZON_URL, "STELLAR_HORIZON_URL")
    ),
    usdcAssetCode: requireEnv(
      process.env.STELLAR_USDC_ASSET_CODE,
      "STELLAR_USDC_ASSET_CODE"
    ).toUpperCase(),
    usdcAssetIssuer: requireEnv(
      process.env.STELLAR_USDC_ASSET_ISSUER,
      "STELLAR_USDC_ASSET_ISSUER"
    ),
    escrowPublicKey: requireEnv(
      process.env.STELLAR_ESCROW_PUBLIC_KEY,
      "STELLAR_ESCROW_PUBLIC_KEY"
    ),
    allowedAmountDelta: parseAmountDelta(
      process.env.STELLAR_VERIFY_ALLOWED_AMOUNT_DELTA
    ),
    retryAttempts: parsePositiveInteger(
      process.env.STELLAR_VERIFY_RETRY_ATTEMPTS,
      DEFAULT_RETRY_ATTEMPTS,
      "STELLAR_VERIFY_RETRY_ATTEMPTS"
    ),
    retryBaseDelayMs: parsePositiveInteger(
      process.env.STELLAR_VERIFY_RETRY_BASE_DELAY_MS,
      DEFAULT_RETRY_BASE_DELAY_MS,
      "STELLAR_VERIFY_RETRY_BASE_DELAY_MS"
    ),
  };
}