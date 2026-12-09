import { sql, type Selectable } from 'kysely';
import type { Evidence } from '../model/evidence.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import type { Db, FindingsTable } from './db.js';
import { json } from './db.js';
import type { RecordSink } from './record-sink.js';

export type FindingRow = Selectable<FindingsTable>;

export interface FindingUpsert {
  workloadId: string;
  subjectKind: string;
  subjectKey: string;
  subjectLabel: string;
  category: string;
  family: string | null;
  grade: 'definite' | 'strong' | 'weak';
  allowed: boolean;
  grey: boolean;
  kbVersion: string;
  evidence: Evidence[];
}

export interface FindingFilter {
  active?: boolean;
  /** false: leave out plainly allowed categories (allowed, not grey); true: only those. */
  allowed?: boolean;
  grade?: 'definite' | 'strong' | 'weak';
  category?: string;
  workloadId?: string;
  /** Matching workloads (the `q` search resolved against the inventory). */
  workloadIds?: string[];
}

const CHUNK = 200;
/** Findings that have been gone this long are deleted (process subjects come and go). */
const PRUNE_BATCH = 500;
export const INACTIVE_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

export class FindingStore {
  constructor(private readonly db: Db) {}

  /**
   * One evaluation of one host: upserts what the latest snapshot supports, then marks the host's other findings inactive.
   * Seen times are the snapshot's observation time.
   */
  async applyEvaluation(serverId: string, evalId: string, takenAt: Date, findings: readonly FindingUpsert[]): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      for (let i = 0; i < findings.length; i += CHUNK) {
        const part = findings.slice(i, i + CHUNK);
        await trx.insertInto('findings').values(part.map((f) => ({
          server_id: serverId, workload_id: f.workloadId, subject_kind: f.subjectKind, subject_key: f.subjectKey, subject_label: f.subjectLabel,
          category: f.category, family: f.family, grade: f.grade, allowed: f.allowed, grey: f.grey, first_seen_at: takenAt, last_seen_at: takenAt,
          active: true, eval_id: evalId, kb_version: f.kbVersion, evidence: json(f.evidence),
        }))).onConflict((oc) => oc.columns(['workload_id', 'subject_kind', 'subject_key', 'category']).doUpdateSet((eb) => ({
          server_id: eb.ref('excluded.server_id'), subject_label: eb.ref('excluded.subject_label'), family: eb.ref('excluded.family'), grade: eb.ref('excluded.grade'),
          allowed: eb.ref('excluded.allowed'), grey: eb.ref('excluded.grey'), last_seen_at: eb.ref('excluded.last_seen_at'), active: true, eval_id: eb.ref('excluded.eval_id'),
          kb_version: eb.ref('excluded.kb_version'), evidence: eb.ref('excluded.evidence'),
        }))).execute();
      }
      await trx.updateTable('findings').set({ active: false }).where('server_id', '=', serverId).where('active', '=', true).where('eval_id', '!=', evalId).execute();
    });
  }

  /** Deletes findings inactive for `INACTIVE_KEEP_MS`; with a `sink` each batch is archived first and only archived rows are deleted (a failing sink throws, nothing more is deleted). */
  async pruneInactive(now = new Date(), sink?: RecordSink): Promise<number> {
    const cutoff = new Date(now.getTime() - INACTIVE_KEEP_MS);
    if (!sink) {
      const result = await this.db.deleteFrom('findings').where('active', '=', false).where('last_seen_at', '<', cutoff).executeTakeFirst();
      return Number(result.numDeletedRows);
    }
    let deleted = 0;
    for (;;) {
      const rows = await this.db.selectFrom('findings').selectAll().where('active', '=', false).where('last_seen_at', '<', cutoff).orderBy('id').limit(PRUNE_BATCH).execute();
      if (rows.length === 0) return deleted;
      await sink.archive('finding', rows, now);
      // Re-checked: a finding that became active again in the meantime stays (its archived copy is just a duplicate of history).
      const result = await this.db.deleteFrom('findings').where('id', 'in', rows.map((r) => r.id)).where('active', '=', false).where('last_seen_at', '<', cutoff).executeTakeFirst();
      deleted += Number(result.numDeletedRows);
      if (rows.length < PRUNE_BATCH) return deleted;
    }
  }

  async get(id: string): Promise<FindingRow | null> {
    return (await this.db.selectFrom('findings').selectAll().where('id', '=', id).executeTakeFirst()) ?? null;
  }

  async page(filter: FindingFilter, limit: number, cursorText?: string): Promise<{ rows: FindingRow[]; nextCursor: string | null }> {
    let query = this.db.selectFrom('findings').selectAll();
    if (filter.active !== undefined) query = query.where('active', '=', filter.active);
    if (filter.allowed === false) query = query.where((eb) => eb.or([eb('allowed', '=', false), eb('grey', '=', true)]));
    if (filter.allowed === true) query = query.where('allowed', '=', true).where('grey', '=', false);
    if (filter.grade) query = query.where('grade', '=', filter.grade);
    if (filter.category) query = query.where('category', '=', filter.category);
    if (filter.workloadId) query = query.where('workload_id', '=', filter.workloadId);
    if (filter.workloadIds) query = filter.workloadIds.length === 0 ? query.where(sql<boolean>`false`) : query.where('workload_id', 'in', filter.workloadIds);
    const cursor = cursorText ? decodeCursor(cursorText) : null;
    if (cursorText && !cursor) throw new Error('invalid cursor');
    if (cursor) query = query.where((eb) => eb.or([eb('last_seen_at', '<', cursor.at), eb.and([eb('last_seen_at', '=', cursor.at), eb('id', '<', cursor.key)])]));
    const rows = await query.orderBy('last_seen_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute();
    const more = rows.length > limit;
    const items = more ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];
    return { rows: items, nextCursor: more && last ? encodeCursor({ at: last.last_seen_at, key: last.id }) : null };
  }

  async activeCounts(): Promise<{ byGrade: Record<'definite' | 'strong' | 'weak', number>; prohibitedByCategory: Record<string, number> }> {
    const byGrade = { definite: 0, strong: 0, weak: 0 };
    // Allowed (non-grey) categories explain things away; counting them would bury what needs a look.
    for (const r of await this.db.selectFrom('findings').select('grade').select((eb) => eb.fn.countAll<number>().as('n')).where('active', '=', true)
      .where((eb) => eb.or([eb('allowed', '=', false), eb('grey', '=', true)])).groupBy('grade').execute()) {
      byGrade[r.grade] = Number(r.n);
    }
    const prohibitedByCategory: Record<string, number> = {};
    const rows = await this.db.selectFrom('findings').select('category').select((eb) => eb.fn.countAll<number>().as('n'))
      .where('active', '=', true).where('allowed', '=', false).where('grey', '=', false).groupBy('category').execute();
    for (const r of rows) prohibitedByCategory[r.category] = Number(r.n);
    return { byGrade, prohibitedByCategory };
  }
}
