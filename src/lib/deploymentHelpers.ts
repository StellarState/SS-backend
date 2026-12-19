/**
 * Helpers for issues #1052, #1059, #1061, #1062.
 * Pure and side-effect free so they can be unit-tested without a database.
 */

/** #1052: rejects direct process.env reads outside the config module. */
export function isDirectEnvRead(line: string): boolean {
  return /\bprocess\.env\b/.test(line) && !line.trim().startsWith('//');
}

/** #1059: startup order of app composition modules must stay stable. */
export const APP_COMPOSITION_ORDER = [
  'config',
  'middleware',
  'routes',
  'workers',
  'shutdown',
] as const;

/** #1061: classifies a test file by its name and location. */
export function classifyTest(path: string): 'unit' | 'integration' {
  return /integration|e2e|database|\.pg\./.test(path) ? 'integration' : 'unit';
}

export interface ProbeResult {
  endpoint: string;
  status: number;
  latencyMs: number;
  ok: boolean;
}

/** #1062: a deployment probe fails if any endpoint is unhealthy. */
export function smokePassed(results: readonly ProbeResult[]): boolean {
  return results.length > 0 && results.every((r) => r.ok && r.status < 400);
}
