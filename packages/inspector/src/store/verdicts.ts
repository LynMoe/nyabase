import type { Selectable } from 'kysely';
import type { BinaryVerdict } from '../kb/verdicts.js';
import { resolveVerdicts } from '../kb/verdicts.js';
import type { Db, VerdictsTable } from './db.js';

const CHUNK = 1000;

function toVerdict(row: Selectable<VerdictsTable>): BinaryVerdict {
  return {
    sha256: row.sha256, category: row.category, family: row.family, by: row.by, producer: row.producer,
    explainsProcess: row.explains_process, note: row.note, confidence: row.confidence, at: row.at.toISOString(),
  };
}

/** The verdict history (append-only) and its resolution: human > image > model, then newest. */
export class VerdictStore {
  constructor(private readonly db: Db) {}

  async add(verdict: BinaryVerdict): Promise<void> {
    await this.db.insertInto('verdicts').values({
      sha256: verdict.sha256, category: verdict.category, family: verdict.family, by: verdict.by, producer: verdict.producer,
      explains_process: verdict.explainsProcess, note: verdict.note, confidence: verdict.confidence ?? null, at: verdict.at,
    }).execute();
  }

  /** Inserts verdicts that are not already stored identically (so re-importing a file adds nothing). Returns how many were new. */
  async importMany(verdicts: readonly BinaryVerdict[]): Promise<number> {
    let added = 0;
    await this.db.transaction().execute(async (trx) => {
      for (const v of verdicts) {
        const same = await trx.selectFrom('verdicts').select('id')
          .where('sha256', '=', v.sha256).where('by', '=', v.by).where('producer', '=', v.producer).where('category', '=', v.category)
          .where('explains_process', '=', v.explainsProcess).where('note', '=', v.note).where('revoked_at', 'is', null)
          .where((eb) => (v.family === null ? eb('family', 'is', null) : eb('family', '=', v.family))).executeTakeFirst();
        if (same) continue;
        await trx.insertInto('verdicts').values({
          sha256: v.sha256, category: v.category, family: v.family, by: v.by, producer: v.producer, explains_process: v.explainsProcess, note: v.note, confidence: v.confidence ?? null, at: v.at,
        }).execute();
        added += 1;
      }
    });
    return added;
  }

  /** Effective verdict per sha256 (any `by`, including model suggestions, which only ever give weak evidence). */
  async effective(shas: readonly string[]): Promise<Map<string, BinaryVerdict>> {
    const rows: Selectable<VerdictsTable>[] = [];
    for (let i = 0; i < shas.length; i += CHUNK) {
      const part = shas.slice(i, i + CHUNK);
      if (part.length === 0) continue;
      rows.push(...await this.db.selectFrom('verdicts').selectAll().where('sha256', 'in', part).where('revoked_at', 'is', null).execute());
    }
    rows.sort((a, b) => a.id - b.id);
    return resolveVerdicts(rows.map(toVerdict));
  }

  /** The newest model suggestion per sha256. */
  async latestModelFor(shas: readonly string[]): Promise<Map<string, BinaryVerdict>> {
    const out = new Map<string, BinaryVerdict>();
    for (let i = 0; i < shas.length; i += CHUNK) {
      const part = shas.slice(i, i + CHUNK);
      if (part.length === 0) continue;
      const rows = await this.db.selectFrom('verdicts').selectAll().where('sha256', 'in', part).where('by', '=', 'model').where('revoked_at', 'is', null).orderBy('id').execute();
      for (const row of rows) out.set(row.sha256, toVerdict(row));
    }
    return out;
  }

  /** The newest non-revoked verdict of one `by` for a sha256. */
  async latestBy(sha256: string, by: BinaryVerdict['by']): Promise<BinaryVerdict | null> {
    const row = await this.db.selectFrom('verdicts').selectAll().where('sha256', '=', sha256).where('by', '=', by).where('revoked_at', 'is', null)
      .orderBy('id', 'desc').limit(1).executeTakeFirst();
    return row ? toVerdict(row) : null;
  }

  /** Withdraws every human verdict of the binary. Returns how many were active. */
  async revokeHuman(sha256: string, revokedBy: string, now = new Date()): Promise<number> {
    const result = await this.db.updateTable('verdicts').set({ revoked_at: now, revoked_by: revokedBy })
      .where('sha256', '=', sha256).where('by', '=', 'human').where('revoked_at', 'is', null).executeTakeFirst();
    return Number(result.numUpdatedRows);
  }
}
