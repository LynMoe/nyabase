import { sql } from 'kysely';
import type { Db } from './db.js';
import { triageStatusSql, type TriageContext } from './triage.js';

/** Days are Asia/Shanghai (UTC+8, no DST), the operators' calendar. */
export const STATS_TIMEZONE = 'Asia/Shanghai';
const DAY_MS = 24 * 60 * 60 * 1000;

export interface DayCounts {
  newBinaries: number;
  newBinariesUndecided: number;
  newBinariesDecidedByImage: number;
  newBinariesDecidedByHuman: number;
  newBinariesAuto: number;
  newBinariesNeeded: number;
  humanVerdicts: number;
  investigationsDone: { auto: number; manual: number };
  investigationsFailed: { auto: number; manual: number };
  newFindings: { definite: number; strong: number; weak: number };
  modelTokens: { prompt: number; cached: number; completion: number; investigations: number };
}

export function emptyDay(): DayCounts {
  return {
    newBinaries: 0, newBinariesUndecided: 0, newBinariesDecidedByImage: 0, newBinariesDecidedByHuman: 0, newBinariesAuto: 0, newBinariesNeeded: 0, humanVerdicts: 0,
    investigationsDone: { auto: 0, manual: 0 }, investigationsFailed: { auto: 0, manual: 0 }, newFindings: { definite: 0, strong: 0, weak: 0 },
    modelTokens: { prompt: 0, cached: 0, completion: 0, investigations: 0 },
  };
}

/** The Shanghai calendar date (YYYY-MM-DD) of an instant. */
export function shanghaiDate(at: Date): string {
  return new Date(at.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** The `days` dates ending with today (Shanghai), oldest first. */
export function statsDates(now: Date, days: number): string[] {
  const today = Date.parse(`${shanghaiDate(now)}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) => new Date(today - (days - 1 - i) * DAY_MS).toISOString().slice(0, 10));
}

const DECIDING = (v: string): string => `EXISTS (SELECT 1 FROM verdicts v WHERE v.sha256 = b.sha256 AND v.by = '${v}' AND v.revoked_at IS NULL)`;

/** Shadow-period statistics (design: new undecided binaries a day, human verdicts, model-human agreement). */
export class StatsStore {
  constructor(private readonly db: Db) {}

  async perDay(now: Date, days: number, ctx: TriageContext): Promise<Map<string, DayCounts>> {
    const dates = statsDates(now, days);
    const since = new Date(Date.parse(`${dates[0]}T00:00:00+08:00`));
    const out = new Map(dates.map((d) => [d, emptyDay()]));
    const day = (row: { day: string }): DayCounts | undefined => out.get(row.day);
    const tz = STATS_TIMEZONE;

    // "Undecided" = was ever an investigable undecided group that needed triage (not classified automatically) and has no deciding verdict now;
    // auto / needed are the binary's triage status now (store/triage.ts).
    const binaries = await sql<{ day: string; total: string; human: string; image: string; undecided: string; auto: string; needed: string }>`
      SELECT d::text AS day, count(*) AS total, count(*) FILTER (WHERE human) AS human, count(*) FILTER (WHERE image AND NOT human) AS image,
        count(*) FILTER (WHERE seen AND NOT human AND NOT image) AS undecided,
        count(*) FILTER (WHERE tstatus = 'auto') AS auto, count(*) FILTER (WHERE tstatus = 'needed') AS needed
      FROM (SELECT (b.first_seen_at AT TIME ZONE ${tz})::date AS d, ${sql.raw(DECIDING('human'))} AS human, ${sql.raw(DECIDING('image'))} AS image,
              b.undecided_seen_at IS NOT NULL AS seen, ${triageStatusSql(ctx, 'b.sha256')} AS tstatus
            FROM binaries b WHERE b.first_seen_at >= ${since}) x GROUP BY d`.execute(this.db);
    for (const r of binaries.rows) {
      const c = day(r);
      if (!c) continue;
      c.newBinaries = Number(r.total);
      c.newBinariesDecidedByHuman = Number(r.human);
      c.newBinariesDecidedByImage = Number(r.image);
      c.newBinariesUndecided = Number(r.undecided);
      c.newBinariesAuto = Number(r.auto);
      c.newBinariesNeeded = Number(r.needed);
    }

    const verdicts = await sql<{ day: string; n: string }>`
      SELECT (created_at AT TIME ZONE ${tz})::date::text AS day, count(*) AS n FROM verdicts WHERE by = 'human' AND created_at >= ${since} GROUP BY 1`.execute(this.db);
    for (const r of verdicts.rows) {
      const c = day(r);
      if (c) c.humanVerdicts = Number(r.n);
    }

    const investigations = await sql<{ day: string; state: 'done' | 'failed'; auto: boolean; n: string }>`
      SELECT (finished_at AT TIME ZONE ${tz})::date::text AS day, state, requested_by = 'auto' AS auto, count(*) AS n
      FROM investigations WHERE state IN ('done', 'failed') AND finished_at >= ${since}
        AND coalesce(trace ->> 'quiet', '') <> 'true' GROUP BY 1, 2, 3`.execute(this.db);
    for (const r of investigations.rows) {
      const c = day(r);
      if (!c) continue;
      (r.state === 'done' ? c.investigationsDone : c.investigationsFailed)[r.auto ? 'auto' : 'manual'] += Number(r.n);
    }

    // Tokens come from the traces; a number that is not numeric (hand-edited row) counts as 0.
    const num = (key: string) => sql.raw(`coalesce(CASE WHEN jsonb_typeof(trace -> '${key}') = 'number' THEN (trace ->> '${key}')::numeric END, 0)`);
    const tokens = await sql<{ day: string; prompt: string; cached: string; completion: string; n: string }>`
      SELECT (finished_at AT TIME ZONE ${tz})::date::text AS day, sum(${num('promptTokens')}) AS prompt, sum(${num('cachedTokens')}) AS cached,
        sum(${num('completionTokens')}) AS completion, count(*) AS n
      FROM investigations WHERE state IN ('done', 'failed') AND finished_at >= ${since} AND ${num('promptTokens')} > 0 GROUP BY 1`.execute(this.db);
    for (const r of tokens.rows) {
      const c = day(r);
      if (c) c.modelTokens = { prompt: Number(r.prompt), cached: Number(r.cached), completion: Number(r.completion), investigations: Number(r.n) };
    }

    const findings = await sql<{ day: string; grade: 'definite' | 'strong' | 'weak'; n: string }>`
      SELECT (first_seen_at AT TIME ZONE ${tz})::date::text AS day, grade, count(*) AS n
      FROM findings WHERE first_seen_at >= ${since} AND NOT (allowed AND NOT grey) GROUP BY 1, 2`.execute(this.db);
    for (const r of findings.rows) {
      const c = day(r);
      if (c) c.newFindings[r.grade] += Number(r.n);
    }
    return out;
  }

  /** Binaries with a live human verdict and a live model suggestion: the newest of each. */
  async humanModelPairs(): Promise<{ sha256: string; human: string; model: string }[]> {
    const rows = await sql<{ sha256: string; human: string; model: string }>`
      SELECT h.sha256, h.category AS human, m.category AS model
      FROM (SELECT DISTINCT ON (sha256) sha256, category FROM verdicts WHERE by = 'human' AND revoked_at IS NULL ORDER BY sha256, id DESC) h
      JOIN (SELECT DISTINCT ON (sha256) sha256, category FROM verdicts WHERE by = 'model' AND revoked_at IS NULL ORDER BY sha256, id DESC) m ON m.sha256 = h.sha256`.execute(this.db);
    return rows.rows;
  }
}
