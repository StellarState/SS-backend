/**
 * Subscription grace-period policy (issue #896).
 *
 * A subscription whose paid period has lapsed is not cut off immediately: a
 * renewal payment or the indexer that records it may simply be late. For a
 * bounded, per-subscription-type grace period the subscription stays usable
 * in the `grace` state; once grace runs out it becomes `expired`, which is
 * terminal until an explicit renewal.
 *
 * The policy is configured through the environment and validated at startup.
 * Values outside the configured bounds are rejected rather than clamped, so a
 * typo can never silently grant (or remove) days of access.
 *
 *   SUBSCRIPTION_GRACE_PERIOD_HOURS          default grace for every type (default 0)
 *   SUBSCRIPTION_GRACE_PERIOD_HOURS_BY_TYPE  JSON object, e.g. {"vip":72,"trial":0}
 *   SUBSCRIPTION_GRACE_PERIOD_MIN_HOURS      lower bound for any grace (default 0)
 *   SUBSCRIPTION_GRACE_PERIOD_MAX_HOURS      upper bound for any grace (default 168, at most 720)
 */

export type SubscriptionState = "active" | "grace" | "expired";

export const SUBSCRIPTION_STATES: readonly SubscriptionState[] = ["active", "grace", "expired"];

export const DEFAULT_SUBSCRIPTION_TYPE = "default";

const MS_PER_HOUR = 60 * 60 * 1000;
/** No configuration may grant more than 30 days of grace. */
export const ABSOLUTE_MAX_GRACE_HOURS = 720;
export const DEFAULT_MAX_GRACE_HOURS = 168;
const SUBSCRIPTION_TYPE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface SubscriptionGracePolicyConfig {
  defaultGraceHours: number;
  graceHoursByType: Record<string, number>;
  minGraceHours: number;
  maxGraceHours: number;
}

export class SubscriptionGracePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubscriptionGracePolicyError";
  }
}

function parseHours(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value < 0) {
    throw new SubscriptionGracePolicyError(`${name} must be a non-negative number of hours.`);
  }
  return value;
}

export class SubscriptionGracePolicy {
  private readonly config: SubscriptionGracePolicyConfig;

  constructor(config: SubscriptionGracePolicyConfig) {
    const { minGraceHours, maxGraceHours, defaultGraceHours, graceHoursByType } = config;
    for (const [name, value] of [
      ["minGraceHours", minGraceHours],
      ["maxGraceHours", maxGraceHours],
      ["defaultGraceHours", defaultGraceHours],
    ] as const) {
      if (!Number.isFinite(value) || value < 0) {
        throw new SubscriptionGracePolicyError(`${name} must be a non-negative number of hours.`);
      }
    }
    if (maxGraceHours > ABSOLUTE_MAX_GRACE_HOURS) {
      throw new SubscriptionGracePolicyError(
        `The maximum grace period cannot exceed ${ABSOLUTE_MAX_GRACE_HOURS} hours.`
      );
    }
    if (minGraceHours > maxGraceHours) {
      throw new SubscriptionGracePolicyError(
        "The minimum grace period cannot exceed the maximum grace period."
      );
    }
    const check = (label: string, hours: number) => {
      if (!Number.isFinite(hours) || hours < minGraceHours || hours > maxGraceHours) {
        throw new SubscriptionGracePolicyError(
          `Grace period for ${label} (${hours}h) is outside the configured bounds [${minGraceHours}h, ${maxGraceHours}h].`
        );
      }
    };
    check("the default subscription type", defaultGraceHours);
    for (const [type, hours] of Object.entries(graceHoursByType)) {
      if (!SUBSCRIPTION_TYPE_PATTERN.test(type)) {
        throw new SubscriptionGracePolicyError(
          `Subscription type "${type}" must be lower-case letters, digits, '_' or '-'.`
        );
      }
      if (typeof hours !== "number") {
        throw new SubscriptionGracePolicyError(`Grace period for type "${type}" must be a number.`);
      }
      check(`type "${type}"`, hours);
    }
    this.config = {
      minGraceHours,
      maxGraceHours,
      defaultGraceHours,
      graceHoursByType: { ...graceHoursByType },
    };
  }

  /** Grace period for a subscription type; unknown types use the default. */
  graceMsFor(subscriptionType: string | null | undefined): number {
    const type = normalizeSubscriptionType(subscriptionType);
    const hours = Object.prototype.hasOwnProperty.call(this.config.graceHoursByType, type)
      ? this.config.graceHoursByType[type]
      : this.config.defaultGraceHours;
    return Math.round(hours * MS_PER_HOUR);
  }

  describe(): SubscriptionGracePolicyConfig {
    return { ...this.config, graceHoursByType: { ...this.config.graceHoursByType } };
  }
}

export function normalizeSubscriptionType(raw: string | null | undefined): string {
  const type = (raw ?? "").trim().toLowerCase();
  return type || DEFAULT_SUBSCRIPTION_TYPE;
}

/** Builds the policy from the environment; throws on any invalid or out-of-bounds value. */
export function loadSubscriptionGracePolicy(
  env: NodeJS.ProcessEnv = process.env
): SubscriptionGracePolicy {
  let graceHoursByType: Record<string, number> = {};
  const rawByType = env.SUBSCRIPTION_GRACE_PERIOD_HOURS_BY_TYPE?.trim();
  if (rawByType) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawByType);
    } catch {
      throw new SubscriptionGracePolicyError(
        "SUBSCRIPTION_GRACE_PERIOD_HOURS_BY_TYPE must be a JSON object of type to hours."
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SubscriptionGracePolicyError(
        "SUBSCRIPTION_GRACE_PERIOD_HOURS_BY_TYPE must be a JSON object of type to hours."
      );
    }
    graceHoursByType = parsed as Record<string, number>;
  }

  return new SubscriptionGracePolicy({
    defaultGraceHours: parseHours(
      env.SUBSCRIPTION_GRACE_PERIOD_HOURS,
      0,
      "SUBSCRIPTION_GRACE_PERIOD_HOURS"
    ),
    graceHoursByType,
    minGraceHours: parseHours(
      env.SUBSCRIPTION_GRACE_PERIOD_MIN_HOURS,
      0,
      "SUBSCRIPTION_GRACE_PERIOD_MIN_HOURS"
    ),
    maxGraceHours: parseHours(
      env.SUBSCRIPTION_GRACE_PERIOD_MAX_HOURS,
      DEFAULT_MAX_GRACE_HOURS,
      "SUBSCRIPTION_GRACE_PERIOD_MAX_HOURS"
    ),
  });
}

export interface SubscriptionStateEvaluation {
  state: SubscriptionState;
  /** Whether the subscription currently grants access. */
  accessGranted: boolean;
  /** When grace ends (or ended); null when the subscription has not lapsed or never expires. */
  graceEndsAt: Date | null;
}

/**
 * The single definition of a subscription's state, shared by the database
 * lifecycle sweep and the on-chain status endpoint so both always agree:
 *
 *   now < expiresAt                       -> active
 *   expiresAt <= now < expiresAt + grace  -> grace   (access kept)
 *   now >= expiresAt + grace              -> expired (access lost)
 *
 * A subscription without an expiry never lapses.
 */
export function evaluateSubscriptionState(input: {
  expiresAt: Date | null;
  now: Date;
  graceMs: number;
}): SubscriptionStateEvaluation {
  if (!input.expiresAt) {
    return { state: "active", accessGranted: true, graceEndsAt: null };
  }
  const expiresMs = input.expiresAt.getTime();
  const nowMs = input.now.getTime();
  if (nowMs < expiresMs) {
    return { state: "active", accessGranted: true, graceEndsAt: null };
  }
  const graceEndsAt = new Date(expiresMs + Math.max(0, input.graceMs));
  if (nowMs < graceEndsAt.getTime()) {
    return { state: "grace", accessGranted: true, graceEndsAt };
  }
  return { state: "expired", accessGranted: false, graceEndsAt };
}
