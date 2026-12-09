import { describe, expect, it } from 'vitest';
import { statsDays, modelAgreement } from './admin-stats.js';
import { statsDates, shanghaiDate } from '../store/stats.js';

const kb = { categories: [
  { id: 'tunnel', allowed: false }, { id: 'mining', allowed: false }, { id: 'devtools', allowed: true },
] } as never;

describe('stats helpers', () => {
  it('numbers days in Asia/Shanghai, oldest first', () => {
    expect(shanghaiDate(new Date('2026-12-07T16:00:00Z'))).toBe('2026-12-08');
    expect(shanghaiDate(new Date('2026-12-07T15:59:59Z'))).toBe('2026-12-07');
    expect(statsDates(new Date('2026-12-08T01:00:00Z'), 3)).toEqual(['2026-12-06', '2026-12-07', '2026-12-08']);
    expect(statsDates(new Date('2026-03-01T00:00:00Z'), 2)).toEqual(['2026-02-28', '2026-03-01']);
  });
  it('validates the window', () => {
    expect(statsDays({})).toBe(14);
    expect(statsDays({ days: '60' })).toBe(60);
    for (const bad of ['0', '61', 'x', '1.5', '-1', '']) expect(() => statsDays({ days: bad })).toThrow(/days must be/);
  });
  it('compares model suggestions with human verdicts by category and by allowed side', () => {
    const result = modelAgreement([
      { human: 'tunnel', model: 'tunnel' },
      { human: 'tunnel', model: 'mining' },
      { human: 'benign', model: 'devtools' },
      { human: 'benign', model: 'tunnel' },
      { human: 'tunnel', model: 'not-in-kb' },
    ], kb);
    expect(result).toEqual({ compared: 5, exactMatches: 1, exactRate: 0.2, allowedComparable: 4, allowedAgreements: 3, allowedRate: 0.75 });
    expect(modelAgreement([], kb)).toMatchObject({ compared: 0, exactRate: null, allowedRate: null });
  });
});
