import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InspectionStatsDto } from '@nyabase/common';

const day = (date: string, newBinaries: number) => ({
  date, newBinaries, newBinariesUndecided: 1, newBinariesDecidedByImage: 0, newBinariesDecidedByHuman: 0, newBinariesAuto: 5, newBinariesNeeded: 1, humanVerdicts: 2,
  investigationsDone: { auto: 3, manual: 1 }, investigationsFailed: { auto: 1, manual: 0 },
  newFindings: { definite: 4, strong: 5, weak: 6 },
  modelTokens: newBinaries === 9 ? { prompt: 1_250_000, cached: 800_000, completion: 4500, investigations: 60 } : { prompt: 0, cached: 0, completion: 0, investigations: 0 },
});
const stats = (compared: number): InspectionStatsDto => ({
  days: 14, timezone: 'Asia/Shanghai', perDay: [day('2026-12-08', 7), day('2026-12-09', 9)], undecidedNow: 0,
  modelAgreement: compared === 0
    ? { compared, exactMatches: 0, exactRate: null, allowedComparable: 0, allowedAgreements: 0, allowedRate: null }
    : { compared, exactMatches: 4, exactRate: 0.8, allowedComparable: 4, allowedAgreements: 3, allowedRate: 0.75 },
});
const get = vi.fn(async (_path: string): Promise<unknown> => stats(5));
vi.mock('../../lib/api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api.js')>()),
  api: { get },
}));
const { ShadowStats } = await import('./shadow-stats.js');

function renderStats() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><ShadowStats /></QueryClientProvider>);
}
afterEach(() => { cleanup(); get.mockClear(); });

describe('ShadowStats', () => {
  it('lists days newest first with the agreement summary', async () => {
    renderStats();
    expect((await screen.findByTestId('inspection-agreement')).textContent)
      .toBe('模型与人工一致率：类别 80%（5 个），是否违规 75%（4 个）');
    expect(get).toHaveBeenCalledWith('/admin/inspection/stats?days=14');
    expect(screen.getAllByTestId('stats-tokens').map((cell) => cell.textContent)).toEqual(['1.25M / 800K / 4.5K（60 次）', '—']);
    expect(screen.getAllByTestId('stats-row').map((row) => row.firstChild?.textContent)).toEqual(['2026-12-09', '2026-12-08']);
  });

  it('says there is nothing to compare when no verdict pairs exist', async () => {
    get.mockResolvedValueOnce(stats(0));
    renderStats();
    expect(await screen.findByText('暂无可对比的裁决')).toBeTruthy();
  });

  it('shows a dash for token statistics an older inspector build does not send', async () => {
    const { tokensText } = await import('./shadow-stats.js');
    expect(tokensText(undefined)).toBe('—');
  });
});
