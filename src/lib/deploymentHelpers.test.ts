import { describe, expect, it } from 'vitest';
import {
  APP_COMPOSITION_ORDER,
  classifyTest,
  isDirectEnvRead,
  smokePassed,
} from './deploymentHelpers';

describe('config module boundary (#1052)', () => {
  it('flags direct env reads and ignores comments', () => {
    expect(isDirectEnvRead('const x = process.env.PORT')).toBe(true);
    expect(isDirectEnvRead('// process.env.PORT is invalid here')).toBe(false);
  });
});

describe('app composition (#1059)', () => {
  it('keeps startup order stable', () => {
    expect(APP_COMPOSITION_ORDER[0]).toBe('config');
    expect(APP_COMPOSITION_ORDER.at(-1)).toBe('shutdown');
  });
});

describe('test classification (#1061)', () => {
  it('separates unit from integration tests', () => {
    expect(classifyTest('tests/unit/foo.test.ts')).toBe('unit');
    expect(classifyTest('tests/integration/users.pg.test.ts')).toBe('integration');
  });
});

describe('deployment smoke (#1062)', () => {
  it('requires every endpoint to pass', () => {
    const ok = { endpoint: '/health', status: 200, latencyMs: 5, ok: true };
    expect(smokePassed([ok])).toBe(true);
    expect(smokePassed([ok, { ...ok, endpoint: '/ready', status: 503, ok: false }])).toBe(false);
  });
});
