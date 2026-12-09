import { describe, expect, it } from 'vitest';
import { ncPipeRelay } from './argv-helpers.js';
import { completeContext } from './check.js';
import type { KbSignature } from './format.js';
import { hostileInputs, hostileTimingProblems, regexLiterals } from './hostile.js';

const sig = (match: string): KbSignature => ({
  id: 'hostile-test', version: 1, kind: 'process', family: null, category: 'tunnel', grade: 'weak', description: 'x', match, detail: 'x',
  tests: { positive: [], negative: [] },
} as unknown as KbSignature);
const ctx = (process: { comm: string; argv: string[]; exePath: string }): Record<string, unknown> => completeContext('process', { process, binary: null });

describe('hostile input timing', () => {
  it('extracts regex literals', () => {
    expect(regexLiterals(String.raw`a.matches('^x[.]y$') && b.matches("z+")`)).toEqual(['^x[.]y$', 'z+']);
  });

  it('flags the old nc-pipe-relay regex and a nested quantifier', () => {
    const old = sig(String.raw`process.argv.exists(a, a.matches('(^|[ ;|&])(nc|ncat|netcat)[ ][^|]*-[a-z]*l[^|]*[|][ ]*(nc|ncat|netcat)[ ]'))`);
    expect(hostileTimingProblems([old], ctx, 50).join('\n')).toMatch(/hostile-test: regex/);
    const nested = sig(`process.argv.exists(a, a.matches('^(a+)+$'))`);
    expect(hostileTimingProblems([nested], ctx, 50)).not.toEqual([]);
  });

  it('accepts linear patterns', () => {
    expect(hostileTimingProblems([sig(`process.argv.exists(a, a.matches('(^|/)jupyter[-_](lab|notebook)'))`)], ctx, 50)).toEqual([]);
    expect(hostileInputs(['nc']).every((s) => s.length <= 4096)).toBe(true);
  });
});

describe('ncPipeRelay', () => {
  it('matches a listening nc piped into nc', () => {
    expect(ncPipeRelay('nc -l -p 8080 | nc 203.0.113.9 80')).toBe(true);
    expect(ncPipeRelay('echo hi; ncat -lk 8080|ncat 203.0.113.9 80')).toBe(true);
    expect(ncPipeRelay('nc -zv 203.0.113.9 22 | tee out.txt')).toBe(false);
    expect(ncPipeRelay('cat a | nc 203.0.113.9 80')).toBe(false);
  });

  it('is fast on hostile input', () => {
    const text = ' nc -ll'.repeat(600).slice(0, 4000);
    const start = Date.now();
    for (let i = 0; i < 50; i += 1) ncPipeRelay(text + ' | nc x');
    expect(Date.now() - start).toBeLessThan(500);
  });
});
