import { INSPECTION_STATS_DEFAULT_DAYS, INSPECTION_STATS_MAX_DAYS, type InspectionModelAgreementDto, type InspectionStatsDto } from '@nyabase/common';
import type { KnowledgeBase } from '../kb/format.js';
import { emptyDay, statsDates, STATS_TIMEZONE, StatsStore } from '../store/stats.js';
import type { AdminDeps } from './admin-deps.js';
import { TriageStore } from '../store/triage.js';
import { triageContext } from './admin-triage.js';
import { HttpError } from './http-util.js';

/** The benign verdict is "nothing to see": allowed. */
const BENIGN = 'benign';

function allowedOf(kb: Pick<KnowledgeBase, 'categories'>, category: string): boolean | null {
  if (category === BENIGN) return true;
  return kb.categories.find((c) => c.id === category)?.allowed ?? null;
}

const rate = (n: number, of: number): number | null => (of === 0 ? null : Math.round((n / of) * 1000) / 1000);

/** Model suggestions against human verdicts: same category, and same side of allowed / prohibited. Pure. */
export function modelAgreement(pairs: readonly { human: string; model: string }[], kb: Pick<KnowledgeBase, 'categories'>): InspectionModelAgreementDto {
  let exact = 0;
  let comparable = 0;
  let agree = 0;
  for (const p of pairs) {
    if (p.human === p.model) exact += 1;
    const human = allowedOf(kb, p.human);
    const model = allowedOf(kb, p.model);
    if (human === null || model === null) continue;
    comparable += 1;
    if (human === model) agree += 1;
  }
  return { compared: pairs.length, exactMatches: exact, exactRate: rate(exact, pairs.length), allowedComparable: comparable, allowedAgreements: agree, allowedRate: rate(agree, comparable) };
}

export function statsDays(query: Record<string, string>): number {
  if (query.days === undefined) return INSPECTION_STATS_DEFAULT_DAYS;
  const days = Number(query.days);
  if (!/^\d+$/.test(query.days) || days < 1 || days > INSPECTION_STATS_MAX_DAYS) throw new HttpError(400, 'INVALID_QUERY', `days must be 1..${INSPECTION_STATS_MAX_DAYS}`);
  return days;
}

export async function stats(deps: AdminDeps, query: Record<string, string>): Promise<InspectionStatsDto> {
  const days = statsDays(query);
  const now = (deps.now ?? (() => new Date()))();
  const store = new StatsStore(deps.db);
  const ctx = triageContext(deps);
  const [perDay, pairs, counts] = await Promise.all([store.perDay(now, days, ctx), store.humanModelPairs(), new TriageStore(deps.db).counts(ctx)]);
  return {
    days,
    timezone: STATS_TIMEZONE,
    perDay: statsDates(now, days).map((date) => ({ date, ...(perDay.get(date) ?? emptyDay()) })),
    modelAgreement: modelAgreement(pairs, deps.kb.kb),
    undecidedNow: counts.needed,
  };
}
