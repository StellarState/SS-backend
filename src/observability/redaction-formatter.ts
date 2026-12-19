import winston from "winston";

const STELLAR_SECRET_KEY_PATTERN = /\bS[A-Z0-9]{55}\b/g;
const STELLAR_SECRET_KEY_REDACTED =
  "S*******************************************************";

const JWT_PATTERN =
  /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g;

const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9_\-.~+/]+=*/gi;
const BASIC_AUTH_PATTERN = /Basic\s+[A-Za-z0-9+/=]+/gi;
const INLINE_SECRET_PATTERN =
  /\b(api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|password)=([^\s&"']+)/gi;

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// Compared after normalising the key (lowercased, "-" and "_" removed), so
// "Authorization", "x-admin-key" and "wallet_secret_key" all match regardless
// of how the caller spelled them.
const SENSITIVE_KEY_NAMES = new Set(
  [
    "password",
    "secret",
    "secretKey",
    "privateKey",
    "platformSecretKey",
    "jwt",
    "token",
    "accessToken",
    "refreshToken",
    "idToken",
    "authorization",
    "proxyAuthorization",
    "auth",
    "cookie",
    "setCookie",
    "credential",
    "credentials",
    "apiKey",
    "adminKey",
    "xAdminKey",
    "xApiKey",
    "seed",
    "seedPhrase",
    "mnemonic",
    "passphrase",
    "walletKey",
    "walletSecret",
    "walletSecretKey",
    "walletPrivateKey",
    "signingKey",
    "signature",
    "xSignature",
  ].map((key) => normalizeKey(key))
);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_NAMES.has(normalizeKey(key));
}

function replaceWithReset(
  input: string,
  pattern: RegExp,
  replacement: string | ((...args: string[]) => string)
): string {
  pattern.lastIndex = 0;
  return input.replace(pattern, replacement as never);
}

function redactStringValue(value: string): string {
  let result = replaceWithReset(
    value,
    STELLAR_SECRET_KEY_PATTERN,
    STELLAR_SECRET_KEY_REDACTED
  );
  result = replaceWithReset(result, BEARER_PATTERN, "Bearer ***");
  result = replaceWithReset(result, BASIC_AUTH_PATTERN, "Basic ***");
  result = replaceWithReset(result, JWT_PATTERN, "eyJ***.eyJ***.***");
  result = replaceWithReset(
    result,
    INLINE_SECRET_PATTERN,
    (_match: string, key: string) => `${key}=[REDACTED]`
  );
  return result;
}

function redactError(err: Error, seen: WeakSet<object>): Record<string, unknown> {
  const output: Record<string, unknown> = {
    name: err.name,
    message: redactStringValue(err.message),
  };

  if (typeof err.stack === "string") {
    output.stack = redactStringValue(err.stack);
  }

  const candidate = err as Error & { code?: unknown; cause?: unknown };
  if (candidate.code !== undefined) {
    output.code = redactValue(candidate.code, seen);
  }
  if (candidate.cause !== undefined) {
    output.cause = redactValue(candidate.cause, seen);
  }

  return output;
}

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    return redactStringValue(value);
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  if (Buffer.isBuffer(value)) {
    return `[Buffer:${value.length}B]`;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (value instanceof Error) {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    return redactError(value, seen);
  }

  if (seen.has(value)) {
    return "[Circular]";
  }

  if (Array.isArray(value)) {
    seen.add(value);
    return value.map((item) => redactValue(item, seen));
  }

  return redactObjectValues(value as Record<string, unknown>, seen);
}

function redactObjectValues(
  obj: Record<string, unknown>,
  seen: WeakSet<object> = new WeakSet()
): Record<string, unknown> {
  if (seen.has(obj)) {
    return { "[Circular]": true };
  }
  seen.add(obj);

  const redacted: Record<string, unknown> = {};

  for (const key of Object.keys(obj)) {
    if (DANGEROUS_KEYS.has(key) || !Object.prototype.hasOwnProperty.call(obj, key)) {
      continue;
    }

    if (isSensitiveKey(key)) {
      redacted[key] = "[REDACTED]";
    } else {
      redacted[key] = redactValue(obj[key], seen);
    }
  }

  return redacted;
}

export function redactionFormat(): winston.Logform.Format {
  return winston.format((info) => {
    if (typeof info.message === "string") {
      info.message = redactStringValue(info.message);
    }

    if (typeof info.stack === "string") {
      info.stack = redactStringValue(info.stack);
    }

    const record = info as Record<string, unknown>;
    const {
      level: _level,
      message: _message,
      timestamp: _timestamp,
      stack: _stack,
      ...rest
    } = record;

    // Redact in place rather than returning a rebuilt object so Winston
    // preserves Symbol.for("level") and transport filtering metadata.
    const redactedRest = redactObjectValues(rest);
    for (const [key, value] of Object.entries(redactedRest)) {
      record[key] = value;
    }

    return info;
  })();
}

export function redactString(input: string): string {
  return redactStringValue(input);
}