import { sql, type ExpressionBuilder, type Selectable, type Transaction } from 'kysely';
import type { InspectionTriageStatus } from '@nyabase/common';
import { zBinaryFacts } from '../analyzers/binary-facts.js';
import type { BinaryFacts } from '../model/facts.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import type { BinariesTable, Database, Db, FactsState } from './db.js';
import { json, stripNul } from './db.js';
import { triageStatusSql, type TriageContext } from './triage.js';

export type BinaryRow = Selectable<BinariesTable>;

export interface SeenBinary {
  sha256: string;
  processCount: number;
  workloadCount: number;
  exePaths: string[];
  size: number | null;
}

const CHUNK = 500;
export const MAX_EXE_PATHS = 6;
/** A binary whose fetch failed this often is given up on (until it is seen again after the retry delay). */
export const MAX_FETCH_ATTEMPTS = 3;
const UNDECIDED_SEEN_REFRESH_MS = 60 * 60 * 1000;
/** A binary in a failed batch this often is run alone from then on. */
export const SOLO_AFTER_BATCH_FAILURES = 2;
/** A binary whose solo analysis failed this often is failed for good. */
export const MAX_SOLO_FAILURES = 3;
/**
 * `recordHost` rewrites shared aggregates (`binaries` rows are shared by all hosts), so concurrent
 * evaluations of different hosts took row locks in different orders and deadlocked; they now queue
 * on this transaction-scoped advisory lock instead (key pair: namespace, 1).
 */
const RECORD_HOST_LOCK_NAMESPACE = 1_856_214_887;
const RECORD_HOST_LOCK_KEY = 1;

/** A human or image verdict (not withdrawn) decides the binary; model suggestions never do. */
export function hasDecidingVerdict(eb: ExpressionBuilder<Database, 'binaries'>) {
  return eb.exists(eb.selectFrom('verdicts').select('verdicts.id').whereRef('verdicts.sha256', '=', 'binaries.sha256').where('verdicts.by', 'in', ['human', 'image']).where('verdicts.revoked_at', 'is', null));
}

/** The binary is in some live host's latest snapshot. */
export function runsOnAHost(eb: ExpressionBuilder<Database, 'binaries'>) {
  return eb.exists(eb.selectFrom('binary_hosts').select('binary_hosts.sha256').whereRef('binary_hosts.sha256', '=', 'binaries.sha256'));
}

/**
 * Binaries the analyzer should look at again for analyzer version `version`: an artifact on disk and either an admin
 * request, or facts (or a failure) from a different version that has not been tried since. Pending binaries are the
 * fresh queue and never in here.
 */
function reanalysisDue(eb: ExpressionBuilder<Database, 'binaries'>, version: string) {
  return eb.and([
    eb('artifact_size', 'is not', null),
    eb('facts_state', 'in', ['analyzed', 'unavailable']),
    eb.or([
      eb('reanalyze_requested', '=', true),
      eb.and([
        sql<boolean>`binaries.analysis_version_tried IS DISTINCT FROM ${version}`,
        eb.or([
          eb.and([eb('facts_state', '=', 'analyzed'), sql<boolean>`binaries.extractor_version IS DISTINCT FROM ${version}`]),
          eb.and([eb('facts_state', '=', 'unavailable'), eb('analysis_failed', '=', true)]),
        ]),
      ]),
    ]),
  ]);
}

function chunks<T>(list: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
}

function sortedUnique(shas: readonly string[]): string[] {
  return [...new Set(shas)].sort();
}

function orderSeenBySha<T extends { sha256: string; size: number | null }>(list: readonly T[]): T[] {
  const bySha = new Map<string, T>();
  for (const item of list) {
    const existing = bySha.get(item.sha256);
    if (!existing || (existing.size === null && item.size !== null)) bySha.set(item.sha256, item);
  }
  return [...bySha.values()].sort((a, b) => (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0));
}

/** Recomputes the cross-host aggregates of `binaries` for these shas from `binary_hosts` (call inside the `recordHost` lock). */
export async function refreshAggregates(trx: Transaction<Database>, shas: readonly string[]): Promise<void> {
  for (const part of chunks(sortedUnique(shas))) {
    await sql`
      UPDATE binaries b SET process_count = a.p, workload_count = a.w, exe_paths = a.paths
      FROM (
        SELECT x.sha, coalesce(sum(h.process_count), 0)::int AS p, coalesce(sum(h.workload_count), 0)::int AS w,
          coalesce((SELECT array_agg(pp) FROM (SELECT DISTINCT unnest(h2.exe_paths) AS pp FROM binary_hosts h2 WHERE h2.sha256 = x.sha ORDER BY 1 LIMIT ${MAX_EXE_PATHS}) q), '{}') AS paths
        FROM unnest(${part}::text[]) AS x(sha) LEFT JOIN binary_hosts h ON h.sha256 = x.sha GROUP BY x.sha
      ) a WHERE b.sha256 = a.sha`.execute(trx);
  }
}

/** Takes the lock that serialises everything writing `binary_hosts` and the aggregates. */
export async function lockBinaryHosts(trx: Transaction<Database>): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(${RECORD_HOST_LOCK_NAMESPACE}, ${RECORD_HOST_LOCK_KEY})`.execute(trx);
}

/** Forgets what one host runs (its sensor is gone) and refreshes the aggregates of those binaries. */
export async function forgetHost(trx: Transaction<Database>, serverId: string): Promise<void> {
  await lockBinaryHosts(trx);
  const rows = await trx.deleteFrom('binary_hosts').where('server_id', '=', serverId).returning('sha256').execute();
  await refreshAggregates(trx, rows.map((r) => r.sha256));
}

/** Binaries seen on the hosts, their facts and artifact state. */
export class BinaryStore {
  constructor(private readonly db: Db) {}

  /** Replaces what one host runs (from its latest snapshot) and refreshes the cross-host aggregates. Returns the shas that are new. */
  async recordHost(serverId: string, seen: readonly SeenBinary[], now: Date): Promise<string[]> {
    const ordered = orderSeenBySha(seen);
    return this.db.transaction().execute(async (trx) => {
      await lockBinaryHosts(trx);
      const before = (await trx.selectFrom('binary_hosts').select('sha256').where('server_id', '=', serverId).execute()).map((r) => r.sha256);
      const known = new Set<string>();
      for (const part of chunks(ordered)) {
        const rows = await trx.selectFrom('binaries').select('sha256').where('sha256', 'in', part.map((s) => s.sha256)).execute();
        for (const r of rows) known.add(r.sha256);
        await trx.insertInto('binaries').values(part.map((s) => ({ sha256: s.sha256, first_seen_at: now, last_seen_at: now, size_bytes: s.size })))
          .onConflict((oc) => oc.column('sha256').doUpdateSet((eb) => ({ last_seen_at: eb.ref('excluded.last_seen_at'), size_bytes: eb.fn.coalesce('excluded.size_bytes', 'binaries.size_bytes') }))).execute();
      }
      await trx.deleteFrom('binary_hosts').where('server_id', '=', serverId).execute();
      for (const part of chunks(ordered)) {
        await trx.insertInto('binary_hosts').values(part.map((s) => ({
          sha256: s.sha256, server_id: serverId, process_count: s.processCount, workload_count: s.workloadCount, exe_paths: s.exePaths.slice(0, MAX_EXE_PATHS),
        }))).execute();
      }
      const touched = sortedUnique([...before, ...ordered.map((s) => s.sha256)]);
      await refreshAggregates(trx, touched);
      return ordered.map((s) => s.sha256).filter((sha) => !known.has(sha));
    });
  }

  /**
   * Records that these executables are running now (first / last seen, size) without touching `binary_hosts` or the aggregates:
   * the per-report artifact step needs the rows to exist before the host's next evaluation. Shares the `recordHost` advisory
   * lock and writes in canonical sha256 order so concurrent reports and evaluations never deadlock on `binaries`.
   */
  async touchSeen(seen: readonly { sha256: string; size: number | null }[], now: Date): Promise<void> {
    const ordered = orderSeenBySha(seen);
    if (ordered.length === 0) return;
    await this.db.transaction().execute(async (trx) => {
      await lockBinaryHosts(trx);
      for (const part of chunks(ordered)) {
        await trx.insertInto('binaries').values(part.map((s) => ({ sha256: s.sha256, first_seen_at: now, last_seen_at: now, size_bytes: s.size })))
          .onConflict((oc) => oc.column('sha256').doUpdateSet((eb) => ({ last_seen_at: eb.ref('excluded.last_seen_at'), size_bytes: eb.fn.coalesce('excluded.size_bytes', 'binaries.size_bytes') }))).execute();
      }
    });
  }

  /** Which of `shas` have analyzed facts (without loading them). */
  async analyzedShas(shas: readonly string[]): Promise<Set<string>> {
    const out = new Set<string>();
    for (const part of chunks(shas)) {
      for (const row of await this.db.selectFrom('binaries').select('sha256').where('sha256', 'in', part).where('facts_state', '=', 'analyzed').execute()) out.add(row.sha256);
    }
    return out;
  }

  async get(sha256: string): Promise<BinaryRow | null> {
    return (await this.db.selectFrom('binaries').selectAll().where('sha256', '=', sha256).executeTakeFirst()) ?? null;
  }

  async getMany(shas: readonly string[]): Promise<Map<string, BinaryRow>> {
    const out = new Map<string, BinaryRow>();
    for (const part of chunks(shas)) {
      for (const row of await this.db.selectFrom('binaries').selectAll().where('sha256', 'in', part).execute()) out.set(row.sha256, row);
    }
    return out;
  }

  /** Facts of the analyzed binaries among `shas`. */
  async factsFor(shas: readonly string[]): Promise<Map<string, BinaryFacts>> {
    const out = new Map<string, BinaryFacts>();
    for (const part of chunks(shas)) {
      const rows = await this.db.selectFrom('binaries').select(['sha256', 'facts']).where('sha256', 'in', part).where('facts_state', '=', 'analyzed').execute();
      for (const row of rows) {
        const parsed = zBinaryFacts.safeParse(row.facts);
        if (parsed.success) out.set(row.sha256, parsed.data);
      }
    }
    return out;
  }

  async hostsRunning(sha256: string): Promise<string[]> {
    return (await this.db.selectFrom('binary_hosts').select('server_id').where('sha256', '=', sha256).execute()).map((r) => r.server_id);
  }

  async setState(shas: readonly string[], state: FactsState, now: Date, error: string | null = null): Promise<void> {
    for (const part of chunks(shas)) {
      await this.db.updateTable('binaries').set({ facts_state: state, facts_state_at: now, facts_error: error === null ? null : stripNul(error) }).where('sha256', 'in', part).execute();
    }
  }

  /** The sensor did not deliver these: back to pending, or unavailable after too many attempts. Returns the ones given up on. */
  async fetchFailed(shas: readonly string[], error: string, now: Date): Promise<string[]> {
    const gaveUp: string[] = [];
    for (const sha of shas) {
      const row = await this.db.updateTable('binaries').set((eb) => ({ fetch_attempts: eb('fetch_attempts', '+', 1) }))
        .where('sha256', '=', sha).returning(['fetch_attempts', 'facts_state', 'analysis_failed']).executeTakeFirst();
      const exhausted = (row?.fetch_attempts ?? 0) >= MAX_FETCH_ATTEMPTS;
      if (exhausted) gaveUp.push(sha);
      if (exhausted) await this.db.updateTable('binaries').set({ reanalyze_requested: false }).where('sha256', '=', sha).execute();
      // A re-fetch for a re-analysis: the facts in use stay.
      if (row?.facts_state === 'analyzed') continue;
      // A binary the analyzer gave up on stays `unavailable` while its re-analysis is retried (`pending` would never be fetched again).
      await this.setState([sha], exhausted || row?.analysis_failed ? 'unavailable' : 'pending', now, error.slice(0, 500));
    }
    return gaveUp;
  }

  /** `storedBytes`: what the file takes on disk when it was stored compressed (null: raw). */
  async storeArtifact(sha256: string, size: number, now: Date, storedBytes: number | null = null): Promise<void> {
    await this.db.updateTable('binaries').set({ artifact_size: size, artifact_stored_bytes: storedBytes, artifact_last_used_at: now, facts_state: 'pending', facts_state_at: now, facts_error: null, analysis_batch_failures: 0, analysis_solo_failures: 0, analysis_failed: false })
      .where('sha256', '=', sha256).where('facts_state', '!=', 'analyzed').execute();
    await this.db.updateTable('binaries').set({ artifact_size: size, artifact_stored_bytes: storedBytes, artifact_last_used_at: now }).where('sha256', '=', sha256).where('facts_state', '=', 'analyzed').execute();
  }

  /** Binaries with an artifact on disk and no facts yet: the analyzer's queue. */
  async awaitingAnalysis(limit: number): Promise<{ sha256: string; size: number; batchFailures: number }[]> {
    const rows = await this.db.selectFrom('binaries').select(['sha256', 'artifact_size', 'analysis_batch_failures']).where('facts_state', '=', 'pending').where('artifact_size', 'is not', null)
      .orderBy('last_seen_at', 'desc').limit(limit).execute();
    return rows.map((r) => ({ sha256: r.sha256, size: r.artifact_size ?? 0, batchFailures: r.analysis_batch_failures }));
  }

  /** Binaries to analyze again for this analyzer version (admin requests first); the old facts stay in use until the new ones are saved. */
  async awaitingReanalysis(version: string, limit: number): Promise<{ sha256: string; size: number; batchFailures: number }[]> {
    const rows = await this.db.selectFrom('binaries').select(['sha256', 'artifact_size', 'analysis_batch_failures']).where((eb) => reanalysisDue(eb, version))
      .orderBy('reanalyze_requested', 'desc').orderBy('last_seen_at', 'desc').limit(limit).execute();
    return rows.map((r) => ({ sha256: r.sha256, size: r.artifact_size ?? 0, batchFailures: r.analysis_batch_failures }));
  }

  /** The analyzer changed: what is due for re-analysis starts with clean failure counters. Returns how many binaries are due. */
  async prepareReanalysis(version: string): Promise<number> {
    // Only counters collected under another analyzer version start over: a restart with the same analyzer keeps them.
    await this.db.updateTable('binaries').set({ analysis_batch_failures: 0, analysis_solo_failures: 0 })
      .where((eb) => reanalysisDue(eb, version)).where((eb) => eb.or([eb('analysis_batch_failures', '>', 0), eb('analysis_solo_failures', '>', 0)]))
      .where(sql<boolean>`binaries.analysis_counters_version IS DISTINCT FROM ${version}`).execute();
    const row = await this.db.selectFrom('binaries').select((eb) => eb.fn.countAll<number>().as('n')).where((eb) => reanalysisDue(eb, version)).executeTakeFirst();
    return Number(row?.n ?? 0);
  }

  /**
   * An admin asks for this binary to be analyzed again (also a decided one that was never fetched: the request
   * overrides "decided binaries are not fetched"); false for `fetching`, which is already on its way.
   */
  async requestReanalysis(sha256: string, refetch: boolean): Promise<boolean> {
    const result = await this.db.updateTable('binaries').set({ reanalyze_requested: true, analysis_batch_failures: 0, analysis_solo_failures: 0, ...(refetch ? { fetch_attempts: 0, refetch_requested_at: null } : {}) })
      .where('sha256', '=', sha256).where('facts_state', 'in', ['analyzed', 'unavailable', 'pending']).executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  /** Shas this host runs whose re-analysis was requested but whose executable is not on disk: the sensor is asked for them. */
  async reanalysisWantedOn(serverId: string): Promise<string[]> {
    const rows = await this.db.selectFrom('binaries').innerJoin('binary_hosts', 'binary_hosts.sha256', 'binaries.sha256').select('binaries.sha256')
      .where('binary_hosts.server_id', '=', serverId).where('binaries.reanalyze_requested', '=', true).where('binaries.artifact_size', 'is', null)
      .where('binaries.facts_state', 'in', ['analyzed', 'unavailable', 'pending']).execute();
    return rows.map((r) => r.sha256);
  }

  /** A sensor was asked for these: re-analysis fetches are not repeated (by any host) before the retry cutoff. */
  async markFetchRequested(shas: readonly string[], now: Date): Promise<void> {
    for (const part of chunks(shas)) await this.db.updateTable('binaries').set({ refetch_requested_at: now }).where('sha256', 'in', part).where('reanalyze_requested', '=', true).execute();
  }

  /** The evaluation saw these as undecided, investigable groups (written at most once an hour per binary, never on every snapshot). */
  async markUndecidedSeen(shas: readonly string[], now: Date): Promise<void> {
    const stale = new Date(now.getTime() - UNDECIDED_SEEN_REFRESH_MS);
    for (const part of chunks(sortedUnique(shas))) {
      await this.db.updateTable('binaries').set({ undecided_seen_at: now }).where('sha256', 'in', part)
        .where((eb) => eb.or([eb('undecided_seen_at', 'is', null), eb('undecided_seen_at', '<', stale)])).execute();
    }
  }

  /** Like `setState`, but a binary whose facts are in use keeps them (a re-fetch must not open a detection gap). */
  async setStateKeepingFacts(shas: readonly string[], state: FactsState, now: Date, error: string | null = null): Promise<void> {
    for (const part of chunks(shas)) {
      await this.db.updateTable('binaries').set({ facts_state: state, facts_state_at: now, facts_error: error === null ? null : stripNul(error) })
        .where('sha256', 'in', part).where('facts_state', '!=', 'analyzed').execute();
      if (state === 'unavailable') await this.db.updateTable('binaries').set({ reanalyze_requested: false }).where('sha256', 'in', part).execute();
    }
  }

  /** Stored artifacts still waiting for analysis (eviction never touches them, so they must not pile up beyond the cap). */
  async pendingArtifactBytes(): Promise<number> {
    const row = await this.db.selectFrom('binaries').select(sql<string>`coalesce(sum(coalesce(artifact_stored_bytes, artifact_size)), 0)`.as('total'))
      .where('artifact_size', 'is not', null).where('facts_state', '=', 'pending').executeTakeFirst();
    return Number(row?.total ?? 0);
  }

  async saveFacts(sha256: string, facts: BinaryFacts, version: string, now: Date): Promise<void> {
    await this.db.updateTable('binaries').set({
      facts: json(facts), facts_state: 'analyzed', facts_state_at: now, facts_error: null, extractor_version: version, fetch_attempts: 0,
      analysis_batch_failures: 0, analysis_solo_failures: 0, analysis_failed: false, analysis_version_tried: version, reanalyze_requested: false,
    }).where('sha256', '=', sha256).execute();
  }

  /** A re-analysis produced worse facts than the ones in use: they stay, and this version is not tried again. */
  async keepFacts(sha256: string, version: string): Promise<void> {
    await this.db.updateTable('binaries').set({ analysis_version_tried: version, reanalyze_requested: false, analysis_batch_failures: 0, analysis_solo_failures: 0 }).where('sha256', '=', sha256).execute();
  }

  /**
   * The analyzer cannot process this executable: unavailable, and not fetched again for it. A binary that
   * already has facts keeps them (a failed re-analysis must not open a detection gap); either way the attempt
   * is recorded so it is not repeated until the analyzer changes.
   */
  async artifactFailed(sha256: string, error: string, now: Date, version: string | null = null): Promise<void> {
    const tried = version === null ? {} : { analysis_version_tried: version };
    await this.db.updateTable('binaries').set({ ...tried, reanalyze_requested: false }).where('sha256', '=', sha256).where('facts_state', '=', 'analyzed').execute();
    await this.db.updateTable('binaries').set({ ...tried, facts_state: 'unavailable', facts_state_at: now, facts_error: stripNul(error).slice(0, 500), analysis_failed: true, reanalyze_requested: false })
      .where('sha256', '=', sha256).where('facts_state', '!=', 'analyzed').execute();
  }

  /**
   * A whole analyzer batch failed (crash, timeout, ...): every member is counted, and after
   * `SOLO_AFTER_BATCH_FAILURES` the binary is run alone. A failure of a batch of one counts
   * against the binary itself; `MAX_SOLO_FAILURES` of those fail it for good. Returns the ones given up on.
   */
  async batchFailed(shas: readonly string[], solo: boolean, error: string, now: Date, version: string | null = null): Promise<string[]> {
    const gaveUp: string[] = [];
    for (const part of chunks(shas)) {
      if (!solo) {
        await this.db.updateTable('binaries').set((eb) => ({ analysis_batch_failures: eb('analysis_batch_failures', '+', 1), ...(version === null ? {} : { analysis_counters_version: version }) })).where('sha256', 'in', part).execute();
        continue;
      }
      const rows = await this.db.updateTable('binaries').set((eb) => ({ analysis_solo_failures: eb('analysis_solo_failures', '+', 1), ...(version === null ? {} : { analysis_counters_version: version }) }))
        .where('sha256', 'in', part).returning(['sha256', 'analysis_solo_failures']).execute();
      for (const row of rows) {
        if (row.analysis_solo_failures < MAX_SOLO_FAILURES) continue;
        gaveUp.push(row.sha256);
        await this.artifactFailed(row.sha256, `the analyzer failed on this executable ${row.analysis_solo_failures} times: ${error}`, now, version);
      }
    }
    return gaveUp;
  }

  /** Executables of `shas` that could be asked for again: pending without an artifact, or unavailable for longer than `retryAfterMs`. */
  async needingArtifact(shas: readonly string[], now: Date, retryAfterMs: number): Promise<Set<string>> {
    const out = new Set<string>();
    const cutoff = new Date(now.getTime() - retryAfterMs);
    for (const part of chunks(shas)) {
      const rows = await this.db.selectFrom('binaries').select(['sha256', 'facts_state', 'facts_state_at', 'artifact_size', 'analysis_failed', 'reanalyze_requested', 'refetch_requested_at']).where('sha256', 'in', part).execute();
      for (const r of rows) {
        // An admin asked for a re-analysis of bytes that are no longer on disk (the facts stay in use meanwhile).
        // One open request per sha: it is asked for again (by any host) only after the same retry cutoff as other fetches.
        if (r.reanalyze_requested && r.artifact_size === null && r.facts_state !== 'fetching') {
          if (r.refetch_requested_at === null || r.refetch_requested_at < cutoff) out.add(r.sha256);
          continue;
        }
        // The analyzer already failed on these bytes: fetching them again (up to 512 MiB) cannot change that.
        if (r.analysis_failed) continue;
        if (r.facts_state === 'pending' && r.artifact_size === null) out.add(r.sha256);
        else if (r.facts_state === 'unavailable' && r.facts_state_at < cutoff) out.add(r.sha256);
        else if (r.facts_state === 'fetching' && r.facts_state_at < cutoff) out.add(r.sha256);
      }
    }
    return out;
  }

  /** Bytes the stored artifacts take on disk (the cap counts these). */
  async artifactBytes(): Promise<number> {
    const row = await this.db.selectFrom('binaries').select(sql<string>`coalesce(sum(coalesce(artifact_stored_bytes, artifact_size)), 0)`.as('total')).where('artifact_size', 'is not', null).executeTakeFirst();
    return Number(row?.total ?? 0);
  }

  /** On disk and as uploaded, for the overview. */
  async artifactTotals(): Promise<{ stored: number; original: number }> {
    const row = await this.db.selectFrom('binaries')
      .select([sql<string>`coalesce(sum(coalesce(artifact_stored_bytes, artifact_size)), 0)`.as('stored'), sql<string>`coalesce(sum(artifact_size), 0)`.as('original')])
      .where('artifact_size', 'is not', null).executeTakeFirst();
    return { stored: Number(row?.stored ?? 0), original: Number(row?.original ?? 0) };
  }

  /** Records that the artifact now takes `storedBytes` on disk (compressed), or null when it is raw again. */
  async setArtifactStoredBytes(sha256: string, storedBytes: number | null): Promise<void> {
    await this.db.updateTable('binaries').set({ artifact_stored_bytes: storedBytes }).where('sha256', '=', sha256).where('artifact_size', 'is not', null).execute();
  }

  /** Stored artifacts that may be evicted (their facts are in, or they are not wanted): those not due for re-analysis first, least recently seen first. */
  async evictionCandidates(analyzerVersion: string | null = null): Promise<{ sha256: string; size: number }[]> {
    let query = this.db.selectFrom('binaries').select(['sha256', 'artifact_size', 'artifact_stored_bytes']).where('artifact_size', 'is not', null).where('facts_state', '!=', 'pending');
    // Binaries waiting for their re-analysis go last: evicting one would leave its old facts in place for good.
    if (analyzerVersion !== null) query = query.orderBy((eb) => eb.case().when(reanalysisDue(eb, analyzerVersion)).then(1).else(0).end());
    const rows = await query.orderBy('last_seen_at').execute();
    return rows.map((r) => ({ sha256: r.sha256, size: r.artifact_stored_bytes ?? r.artifact_size ?? 0 }));
  }

  async clearArtifact(sha256: string): Promise<void> {
    await this.db.updateTable('binaries').set({ artifact_size: null, artifact_stored_bytes: null }).where('sha256', '=', sha256).execute();
  }

  /** Every sha256 with an artifact recorded (for reconciling the data directory). */
  async artifactShas(): Promise<Set<string>> {
    return new Set((await this.db.selectFrom('binaries').select('sha256').where('artifact_size', 'is not', null).execute()).map((r) => r.sha256));
  }

  /** Every artifact recorded, with the bytes recorded as stored on disk (null: recorded as raw). */
  async artifactRecords(): Promise<Map<string, number | null>> {
    const rows = await this.db.selectFrom('binaries').select(['sha256', 'artifact_stored_bytes']).where('artifact_size', 'is not', null).execute();
    return new Map(rows.map((r) => [r.sha256, r.artifact_stored_bytes]));
  }

  /**
   * One page of binaries, newest first. `triage` keeps the binaries with that status (store/triage.ts: the one definition of
   * needed / awaiting / auto; `not-needed` is everything else, undetermined included); `running` is being in some live host's latest snapshot.
   */
  async page(input: { decided?: 'undecided' | 'decided'; running?: boolean; triage?: { status: InspectionTriageStatus | 'not-needed'; ctx: TriageContext }; limit: number; cursor?: string }): Promise<{ rows: BinaryRow[]; nextCursor: string | null }> {
    let query = this.db.selectFrom('binaries').selectAll();
    if (input.decided) query = query.where((eb) => (input.decided === 'decided' ? hasDecidingVerdict(eb) : eb.not(hasDecidingVerdict(eb))));
    if (input.running !== undefined) query = query.where((eb) => (input.running ? runsOnAHost(eb) : eb.not(runsOnAHost(eb))));
    if (input.triage) {
      const { status, ctx } = input.triage;
      query = query.where(status === 'not-needed' ? sql<boolean>`${triageStatusSql(ctx)} IS DISTINCT FROM 'needed'` : sql<boolean>`${triageStatusSql(ctx)} = ${status}`);
    }
    const cursor = input.cursor ? decodeCursor(input.cursor) : null;
    if (input.cursor && !cursor) throw new Error('invalid cursor');
    if (cursor) query = query.where((eb) => eb.or([eb('last_seen_at', '<', cursor.at), eb.and([eb('last_seen_at', '=', cursor.at), eb('sha256', '<', cursor.key)])]));
    const rows = await query.orderBy('last_seen_at', 'desc').orderBy('sha256', 'desc').limit(input.limit + 1).execute();
    const more = rows.length > input.limit;
    const items = more ? rows.slice(0, input.limit) : rows;
    const last = items[items.length - 1];
    return { rows: items, nextCursor: more && last ? encodeCursor({ at: last.last_seen_at, key: last.sha256 }) : null };
  }

  async countByState(): Promise<Record<FactsState, number>> {
    const rows = await this.db.selectFrom('binaries').select(['facts_state']).select((eb) => eb.fn.countAll<number>().as('n')).groupBy('facts_state').execute();
    const out: Record<FactsState, number> = { pending: 0, fetching: 0, analyzed: 0, unavailable: 0 };
    for (const r of rows) out[r.facts_state] = Number(r.n);
    return out;
  }
}
