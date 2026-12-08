import { sql, type ExpressionBuilder, type Selectable, type Transaction } from 'kysely';
import { zBinaryFacts } from '../analyzers/binary-facts.js';
import type { BinaryFacts } from '../model/facts.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import type { BinariesTable, Database, Db, FactsState } from './db.js';
import { json, stripNul } from './db.js';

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

function chunks<T>(list: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
}

/** Recomputes the cross-host aggregates of `binaries` for these shas from `binary_hosts` (call inside the `recordHost` lock). */
export async function refreshAggregates(trx: Transaction<Database>, shas: readonly string[]): Promise<void> {
  for (const part of chunks(shas)) {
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
    return this.db.transaction().execute(async (trx) => {
      await lockBinaryHosts(trx);
      const before = (await trx.selectFrom('binary_hosts').select('sha256').where('server_id', '=', serverId).execute()).map((r) => r.sha256);
      const known = new Set<string>();
      for (const part of chunks(seen)) {
        const rows = await trx.selectFrom('binaries').select('sha256').where('sha256', 'in', part.map((s) => s.sha256)).execute();
        for (const r of rows) known.add(r.sha256);
        await trx.insertInto('binaries').values(part.map((s) => ({ sha256: s.sha256, first_seen_at: now, last_seen_at: now, size_bytes: s.size })))
          .onConflict((oc) => oc.column('sha256').doUpdateSet((eb) => ({ last_seen_at: eb.ref('excluded.last_seen_at'), size_bytes: eb.fn.coalesce('excluded.size_bytes', 'binaries.size_bytes') }))).execute();
      }
      await trx.deleteFrom('binary_hosts').where('server_id', '=', serverId).execute();
      for (const part of chunks(seen)) {
        await trx.insertInto('binary_hosts').values(part.map((s) => ({
          sha256: s.sha256, server_id: serverId, process_count: s.processCount, workload_count: s.workloadCount, exe_paths: s.exePaths.slice(0, MAX_EXE_PATHS),
        }))).execute();
      }
      const touched = [...new Set([...before, ...seen.map((s) => s.sha256)])];
      await refreshAggregates(trx, touched);
      return seen.map((s) => s.sha256).filter((sha) => !known.has(sha));
    });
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
        .where('sha256', '=', sha).returning('fetch_attempts').executeTakeFirst();
      const exhausted = (row?.fetch_attempts ?? 0) >= MAX_FETCH_ATTEMPTS;
      if (exhausted) gaveUp.push(sha);
      await this.setState([sha], exhausted ? 'unavailable' : 'pending', now, error.slice(0, 500));
    }
    return gaveUp;
  }

  async storeArtifact(sha256: string, size: number, now: Date): Promise<void> {
    await this.db.updateTable('binaries').set({ artifact_size: size, artifact_last_used_at: now, facts_state: 'pending', facts_state_at: now, facts_error: null, analysis_batch_failures: 0, analysis_solo_failures: 0, analysis_failed: false })
      .where('sha256', '=', sha256).where('facts_state', '!=', 'analyzed').execute();
    await this.db.updateTable('binaries').set({ artifact_size: size, artifact_last_used_at: now }).where('sha256', '=', sha256).where('facts_state', '=', 'analyzed').execute();
  }

  /** Binaries with an artifact on disk and no facts yet: the analyzer's queue. */
  async awaitingAnalysis(limit: number): Promise<{ sha256: string; size: number; batchFailures: number }[]> {
    const rows = await this.db.selectFrom('binaries').select(['sha256', 'artifact_size', 'analysis_batch_failures']).where('facts_state', '=', 'pending').where('artifact_size', 'is not', null)
      .orderBy('last_seen_at', 'desc').limit(limit).execute();
    return rows.map((r) => ({ sha256: r.sha256, size: r.artifact_size ?? 0, batchFailures: r.analysis_batch_failures }));
  }

  /** Stored artifacts still waiting for analysis (eviction never touches them, so they must not pile up beyond the cap). */
  async pendingArtifactBytes(): Promise<number> {
    const row = await this.db.selectFrom('binaries').select((eb) => eb.fn.coalesce(eb.fn.sum<number>('artifact_size'), eb.val(0)).as('total'))
      .where('artifact_size', 'is not', null).where('facts_state', '=', 'pending').executeTakeFirst();
    return Number(row?.total ?? 0);
  }

  async saveFacts(sha256: string, facts: BinaryFacts, version: string, now: Date): Promise<void> {
    await this.db.updateTable('binaries').set({
      facts: json(facts), facts_state: 'analyzed', facts_state_at: now, facts_error: null, extractor_version: version, fetch_attempts: 0,
      analysis_batch_failures: 0, analysis_solo_failures: 0, analysis_failed: false,
    }).where('sha256', '=', sha256).execute();
  }

  /** The analyzer cannot process this executable: unavailable, and not fetched again for it. */
  async artifactFailed(sha256: string, error: string, now: Date): Promise<void> {
    await this.db.updateTable('binaries').set({ facts_state: 'unavailable', facts_state_at: now, facts_error: stripNul(error).slice(0, 500), analysis_failed: true })
      .where('sha256', '=', sha256).execute();
  }

  /**
   * A whole analyzer batch failed (crash, timeout, ...): every member is counted, and after
   * `SOLO_AFTER_BATCH_FAILURES` the binary is run alone. A failure of a batch of one counts
   * against the binary itself; `MAX_SOLO_FAILURES` of those fail it for good. Returns the ones given up on.
   */
  async batchFailed(shas: readonly string[], solo: boolean, error: string, now: Date): Promise<string[]> {
    const gaveUp: string[] = [];
    for (const part of chunks(shas)) {
      if (!solo) {
        await this.db.updateTable('binaries').set((eb) => ({ analysis_batch_failures: eb('analysis_batch_failures', '+', 1) })).where('sha256', 'in', part).execute();
        continue;
      }
      const rows = await this.db.updateTable('binaries').set((eb) => ({ analysis_solo_failures: eb('analysis_solo_failures', '+', 1) }))
        .where('sha256', 'in', part).returning(['sha256', 'analysis_solo_failures']).execute();
      for (const row of rows) {
        if (row.analysis_solo_failures < MAX_SOLO_FAILURES) continue;
        gaveUp.push(row.sha256);
        await this.artifactFailed(row.sha256, `the analyzer failed on this executable ${row.analysis_solo_failures} times: ${error}`, now);
      }
    }
    return gaveUp;
  }

  /** Executables of `shas` that could be asked for again: pending without an artifact, or unavailable for longer than `retryAfterMs`. */
  async needingArtifact(shas: readonly string[], now: Date, retryAfterMs: number): Promise<Set<string>> {
    const out = new Set<string>();
    const cutoff = new Date(now.getTime() - retryAfterMs);
    for (const part of chunks(shas)) {
      const rows = await this.db.selectFrom('binaries').select(['sha256', 'facts_state', 'facts_state_at', 'artifact_size', 'analysis_failed']).where('sha256', 'in', part).execute();
      for (const r of rows) {
        // The analyzer already failed on these bytes: fetching them again (up to 512 MiB) cannot change that.
        if (r.analysis_failed) continue;
        if (r.facts_state === 'pending' && r.artifact_size === null) out.add(r.sha256);
        else if (r.facts_state === 'unavailable' && r.facts_state_at < cutoff) out.add(r.sha256);
        else if (r.facts_state === 'fetching' && r.facts_state_at < cutoff) out.add(r.sha256);
      }
    }
    return out;
  }

  async artifactBytes(): Promise<number> {
    const row = await this.db.selectFrom('binaries').select((eb) => eb.fn.coalesce(eb.fn.sum<number>('artifact_size'), eb.val(0)).as('total')).where('artifact_size', 'is not', null).executeTakeFirst();
    return Number(row?.total ?? 0);
  }

  /** Stored artifacts that may be evicted (their facts are in, or they are not wanted), least recently seen first. */
  async evictionCandidates(): Promise<{ sha256: string; size: number }[]> {
    const rows = await this.db.selectFrom('binaries').select(['sha256', 'artifact_size']).where('artifact_size', 'is not', null).where('facts_state', '!=', 'pending')
      .orderBy('last_seen_at').execute();
    return rows.map((r) => ({ sha256: r.sha256, size: r.artifact_size ?? 0 }));
  }

  async clearArtifact(sha256: string): Promise<void> {
    await this.db.updateTable('binaries').set({ artifact_size: null }).where('sha256', '=', sha256).execute();
  }

  /** Every sha256 with an artifact recorded (for reconciling the data directory). */
  async artifactShas(): Promise<Set<string>> {
    return new Set((await this.db.selectFrom('binaries').select('sha256').where('artifact_size', 'is not', null).execute()).map((r) => r.sha256));
  }

  async page(input: { decided?: 'undecided' | 'decided'; limit: number; cursor?: string }): Promise<{ rows: BinaryRow[]; nextCursor: string | null }> {
    let query = this.db.selectFrom('binaries').selectAll();
    if (input.decided) {
      const deciding = (eb: ExpressionBuilder<Database, 'binaries'>) => eb.exists(
        eb.selectFrom('verdicts').select('verdicts.id').whereRef('verdicts.sha256', '=', 'binaries.sha256').where('verdicts.by', 'in', ['human', 'image']).where('verdicts.revoked_at', 'is', null),
      );
      query = query.where((eb) => (input.decided === 'decided' ? deciding(eb) : eb.not(deciding(eb))));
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
