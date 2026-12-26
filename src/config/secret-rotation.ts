export type SecretClass =
  "authentication" | "administration" | "webhook" | "integration" | "blockchain" | "infrastructure";

export type SecretRotationState = "current" | "stale" | "unknown";

export interface SecretRotationStatus {
  secretName: string;
  sourceClass: "environment";
  secretClass: SecretClass;
  ageDays: number | null;
  state: SecretRotationState;
}

const ROTATABLE_SECRETS: Array<{ name: string; secretClass: SecretClass }> = [
  { name: "JWT_SECRET", secretClass: "authentication" },
  { name: "JWT_PREVIOUS_SECRET", secretClass: "authentication" },
  { name: "ADMIN_JWT_SECRET", secretClass: "administration" },
  { name: "ADMIN_API_KEY", secretClass: "administration" },
  { name: "IPFS_JWT", secretClass: "integration" },
  { name: "SENDGRID_API_KEY", secretClass: "integration" },
  { name: "KYC_WEBHOOK_SECRET", secretClass: "webhook" },
  { name: "WEBHOOK_SECRET", secretClass: "webhook" },
  { name: "PLATFORM_SECRET_KEY", secretClass: "blockchain" },
  { name: "STELLAR_PLATFORM_SECRET_KEY", secretClass: "blockchain" },
  { name: "DATABASE_URL", secretClass: "infrastructure" },
  { name: "REDIS_URL", secretClass: "infrastructure" },
];

const PLACEHOLDER_PATTERNS = [
  /^your(?:[-_\s]|$)/i,
  /^(?:change(?:me|[-_\s]?this)?|replace(?:me|[-_\s]?this)?|placeholder|example|dummy|sample)(?:[-_\s]|$)/i,
  /^(?:password|default)$/i,
  /^dev[-_\s]secret[-_\s]key$/i,
  /^sg\.x{8,}$/i,
  /^S[X]{20,}$/i,
  /^G[X]{20,}$/i,
];

function isPlaceholder(value: string): boolean {
  const normalized = value.trim();
  if (!normalized) return false;
  if (PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(normalized))) return true;

  const credentialMatch = normalized.match(/^[a-z][a-z\d+.-]*:\/\/[^/@:]+:([^@]*)@/i);
  return Boolean(
    credentialMatch && PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(credentialMatch[1]))
  );
}

export function assertNoPlaceholderSecrets(env: NodeJS.ProcessEnv = process.env): void {
  const placeholders = ROTATABLE_SECRETS.filter(({ name }) => {
    const value = env[name];
    return value !== undefined && isPlaceholder(value);
  }).map(({ name }) => name);

  if (placeholders.length > 0) {
    throw new Error(`Placeholder credentials are not allowed: ${placeholders.join(", ")}.`);
  }
}

function parseRotationDate(raw: string, name: string, now: Date): Date {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(raw)) {
    throw new Error(`${name} must be an ISO-8601 timestamp.`);
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime()) || parsed.getTime() > now.getTime()) {
    throw new Error(`${name} must be a valid timestamp that is not in the future.`);
  }
  return parsed;
}

export function getSecretRotationStatuses(
  env: NodeJS.ProcessEnv = process.env,
  maxAgeDays = 90,
  now: Date = new Date()
): SecretRotationStatus[] {
  return ROTATABLE_SECRETS.flatMap(
    ({ name, secretClass }: { name: string; secretClass: SecretClass }): SecretRotationStatus[] => {
      if (!env[name]?.trim()) return [];

      const rotatedAt = env[`${name}_ROTATED_AT`]?.trim();
      if (!rotatedAt) {
        return [
          {
            secretName: name,
            sourceClass: "environment" as const,
            secretClass,
            ageDays: null,
            state: "unknown" as const,
          },
        ];
      }

      const rotationDate = parseRotationDate(rotatedAt, `${name}_ROTATED_AT`, now);
      const ageDays = Math.floor((now.getTime() - rotationDate.getTime()) / 86_400_000);
      return [
        {
          secretName: name,
          sourceClass: "environment" as const,
          secretClass,
          ageDays,
          state: ageDays >= maxAgeDays ? ("stale" as const) : ("current" as const),
        },
      ];
    }
  );
}
