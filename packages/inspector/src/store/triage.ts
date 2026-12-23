import { sql, type RawBuilder } from 'kysely';
import type { InspectionTriageStatus } from '@nyabase/common';
import type { Db, HostTriageEntry } from './db.js';
import { AUTO_MAX_FAILURES as AUTO_FAILURE_LIMIT, AUTO_MAX_QUIET_FAILURES as AUTO_QUIET_FAILURE_LIMIT, autoFailuresSql } from './misc.js';

/*
 * What needs a person, one definition for the list, the counts and the statistics. Triage itself is computed by the
 * pipeline on every evaluation and stored only inside each live host's evaluation document (`host_snapshots.evaluation
 * -> 'triage'`); a plain binary group's key is its sha256. Merged over the live hosts, for a binary:
 *
 *   needed    some live evaluation has it `flagged`; or some has it `unclaimed` and nothing is going to claim it:
 *             no deciding (human / image) verdict, and the model is not about to look (see `awaiting`)
 *   awaiting  `unclaimed` (and not flagged anywhere), no deciding verdict, and the model is still to look: an investigation
 *             is queued / running, or the model investigates by itself (`autoModel`) and has neither suggested nor finished
 *             an investigation for this binary and fewer than the automatic failure limits are used up
 *   auto      every live evaluation that has it says `auto` (a flag anywhere wins)
 *   null      not an undecided plain-binary group on any live host (decided by findings, gone, or evaluated before triage)
 *
 * An `unclaimed` group that already has a deciding verdict is a stale evaluation (a new verdict re-evaluates the host
 * right away): it is skipped, and the other hosts' entries decide (`auto`, or none). Evaluations written before triage
 * have no entries: their groups count as none of the three until the host's next snapshot (about a minute).
 */

export interface TriageContext {
  /** The model that investigates by itself (model.enabled and model.autoInvestigate), or null: then nothing is ever "awaiting" beyond queued investigations. */
  autoModel: string | null;
  now: Date;
}

const LIVE_ROWS = sql`FROM host_snapshots hs JOIN sensors s ON s.id = hs.sensor_id AND s.revoked_at IS NULL
  CROSS JOIN LATERAL jsonb_array_elements(coalesce(hs.evaluation -> 'triage', '[]'::jsonb)) AS t(item)`;

/** Keys of the groups a live evaluation has with this status (an uncorrelated subquery: PostgreSQL hashes it once). */
export function liveTriageKeys(status: string): RawBuilder<string> {
  return sql<string>`(SELECT t.item ->> 'key' ${LIVE_ROWS} WHERE t.item ->> 'status' = ${status})`;
}

/** Keys of every group a live evaluation has triaged. */
function anyLiveKey(): RawBuilder<string> {
  return sql<string>`(SELECT t.item ->> 'key' ${LIVE_ROWS})`;
}

function decidingVerdict(sha: RawBuilder<unknown>): RawBuilder<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM verdicts dv WHERE dv.sha256 = ${sha} AND dv.revoked_at IS NULL AND dv.by IN ('human', 'image'))`;
}

/** The model is still to look at this binary (see the header). */
export function modelStillToLook(sha: RawBuilder<unknown>, ctx: TriageContext): RawBuilder<boolean> {
  const queued = sql`EXISTS (SELECT 1 FROM investigations qi WHERE qi.sha256 = ${sha} AND qi.state IN ('queued', 'running'))`;
  if (ctx.autoModel === null) return sql<boolean>`(${queued})`;
  const model = ctx.autoModel;
  return sql<boolean>`(${queued} OR (
    NOT EXISTS (SELECT 1 FROM verdicts mv WHERE mv.sha256 = ${sha} AND mv.by = 'model' AND mv.producer = ${model} AND mv.revoked_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM investigations di WHERE di.sha256 = ${sha} AND di.state = 'done' AND di.model = ${model})
    AND ${autoFailuresSql(sha, false, ctx.now)} < ${AUTO_FAILURE_LIMIT}
    AND ${autoFailuresSql(sha, true, ctx.now)} < ${AUTO_QUIET_FAILURE_LIMIT}))`;
}

/** `needed` | `awaiting` | `auto` | NULL for the `sha256` column expression of the current query (default: `binaries.sha256`). */
export function triageStatusSql(ctx: TriageContext, shaColumn = 'binaries.sha256'): RawBuilder<InspectionTriageStatus | null> {
  const sha = sql.ref(shaColumn);
  return sql<InspectionTriageStatus | null>`(CASE
    WHEN ${sha} IN ${liveTriageKeys('flagged')} THEN 'needed'
    WHEN ${sha} IN ${liveTriageKeys('unclaimed')} AND NOT ${decidingVerdict(sha)} THEN
      (CASE WHEN ${modelStillToLook(sha, ctx)} THEN 'awaiting' ELSE 'needed' END)
    WHEN ${sha} IN ${liveTriageKeys('auto')} THEN 'auto'
    ELSE NULL END)`;
}

export interface LiveTriageEntry extends HostTriageEntry {
  serverId: string;
}

export class TriageStore {
  constructor(private readonly db: Db) {}

  /** Status per sha256 (missing = null). */
  async statusFor(shas: readonly string[], ctx: TriageContext): Promise<Map<string, InspectionTriageStatus>> {
    const out = new Map<string, InspectionTriageStatus>();
    if (shas.length === 0) return out;
    const rows = await sql<{ sha256: string; status: InspectionTriageStatus | null }>`
      SELECT binaries.sha256, ${triageStatusSql(ctx)} AS status FROM binaries WHERE binaries.sha256 = ANY(${[...shas]}::text[])`.execute(this.db);
    for (const r of rows.rows) if (r.status !== null) out.set(r.sha256.trim(), r.status);
    return out;
  }

  /** Plain-binary counts by status over the live evaluations. */
  async counts(ctx: TriageContext): Promise<Record<InspectionTriageStatus, number>> {
    const rows = await sql<{ status: InspectionTriageStatus | null; n: string }>`
      SELECT status, count(*) AS n FROM (SELECT ${triageStatusSql(ctx)} AS status FROM binaries WHERE binaries.sha256 IN ${anyLiveKey()}) x GROUP BY status`.execute(this.db);
    const out: Record<InspectionTriageStatus, number> = { needed: 0, awaiting: 0, auto: 0 };
    for (const r of rows.rows) if (r.status !== null) out[r.status] = Number(r.n);
    return out;
  }

  /** The live evaluations' triage entries of these group keys, one per (host, key). */
  async entriesFor(keys: readonly string[]): Promise<Map<string, LiveTriageEntry[]>> {
    const out = new Map<string, LiveTriageEntry[]>();
    if (keys.length === 0) return out;
    const rows = await sql<{ server_id: string; item: HostTriageEntry }>`
      SELECT hs.server_id, t.item ${LIVE_ROWS} WHERE t.item ->> 'key' = ANY(${[...keys]}::text[]) ORDER BY hs.server_id`.execute(this.db);
    for (const r of rows.rows) {
      const list = out.get(r.item.key) ?? [];
      list.push({ ...r.item, serverId: r.server_id });
      out.set(r.item.key, list);
    }
    return out;
  }

  /**
   * Flag episodes of plain binary groups: a binary flagged in this host's evaluation starts an episode (`flagged_since`) when it has
   * none; an episode ends when no live evaluation flags the binary any more. Call after the host's evaluation is stored.
   */
  async updateFlagEpisodes(flaggedHere: readonly string[], now: Date): Promise<void> {
    const ordered = [...new Set(flaggedHere)].sort();
    if (ordered.length > 0) {
      await this.db.updateTable('binaries').set({ flagged_since: now }).where('sha256', 'in', ordered).where('flagged_since', 'is', null).execute();
    }
    await sql`UPDATE binaries SET flagged_since = NULL WHERE flagged_since IS NOT NULL AND sha256 NOT IN ${liveTriageKeys('flagged')}`.execute(this.db);
  }
}
