import { zInspectionInventory, type InspectionGatewayCaller, type InspectionInventory } from '@nyabase/common';
import type { Db } from './db.js';
import { json } from './db.js';
import { sql } from 'kysely';

/** The latest Backend inventory (single row); the inspector never reads the nyabase database. */
export class InventoryStore {
  constructor(private readonly db: Db) {}

  /** Keeps the newest inventory by `generatedAt` (the revision counter restarts with the Backend process, so it only breaks ties). */
  async save(inventory: InspectionInventory, now: Date): Promise<boolean> {
    const current = await this.load();
    if (current) {
      const older = Date.parse(inventory.generatedAt) - Date.parse(current.inventory.generatedAt);
      if (older < 0 || (older === 0 && inventory.revision < current.inventory.revision)) return false;
    }
    await this.db.insertInto('inventory').values({ inventory: json(inventory), revision: inventory.revision, received_at: now })
      .onConflict((oc) => oc.column('singleton').doUpdateSet((eb) => ({ inventory: eb.ref('excluded.inventory'), revision: eb.ref('excluded.revision'), received_at: eb.ref('excluded.received_at') }))).execute();
    return true;
  }

  async load(): Promise<{ inventory: InspectionInventory; receivedAt: Date } | null> {
    const row = await this.db.selectFrom('inventory').selectAll().executeTakeFirst();
    if (!row) return null;
    const parsed = zInspectionInventory.safeParse(row.inventory);
    return parsed.success ? { inventory: parsed.data, receivedAt: row.received_at } : null;
  }
}

export class AdminLog {
  constructor(private readonly db: Db) {}

  async record(caller: InspectionGatewayCaller, action: string, target: string, detail: unknown = null): Promise<void> {
    await this.db.insertInto('admin_log').values({
      actor_id: caller.userId, actor_username: caller.username, impersonator_id: caller.impersonatorId, action, target, detail: detail === null ? null : json(detail),
    }).execute();
  }
}

/** `requested_by` of investigations the service queued by itself. */
export const AUTO_REQUESTER = 'auto';
/** An automatic investigation that fails (no usable answer, gateway error) is not repeated after this many tries. */
export const AUTO_MAX_FAILURES = 2;
/** Ending quietly (the binary stopped running before its turn) is not the model's failure, but still bounded. */
export const AUTO_MAX_QUIET_FAILURES = 5;

export interface InvestigationRow {
  id: number;
  sha256: string;
}

/** The model investigation queue. */
export class InvestigationStore {
  constructor(private readonly db: Db) {}

  /** Queues a binary unless it is already queued or running. */
  async enqueue(sha256: string, requestedBy: string): Promise<boolean> {
    const row = await this.db.insertInto('investigations').values({ sha256, state: 'queued', requested_by: requestedBy })
      .onConflict((oc) => oc.column('sha256').where('state', 'in', ['queued', 'running']).doNothing()).returning('id').executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Of these shas, the ones the model should look at by itself: facts settled (analyzed or unavailable), no deciding
   * verdict, no suggestion and no finished investigation by `model`, not already queued or running, and fewer than
   * `AUTO_MAX_FAILURES` failed automatic investigations (`AUTO_MAX_QUIET_FAILURES` for the "not running" ones).
   * One query for the whole list: every host evaluation asks it.
   */
  async autoCandidates(shas: readonly string[], model: string): Promise<string[]> {
    if (shas.length === 0) return [];
    const rows = await sql<{ sha256: string }>`
      SELECT b.sha256 FROM binaries b
      WHERE b.sha256 = ANY(${[...shas]}::text[]) AND b.facts_state IN ('analyzed', 'unavailable')
        AND NOT EXISTS (SELECT 1 FROM verdicts v WHERE v.sha256 = b.sha256 AND v.revoked_at IS NULL AND (v.by IN ('human', 'image') OR (v.by = 'model' AND v.producer = ${model})))
        AND NOT EXISTS (SELECT 1 FROM investigations i WHERE i.sha256 = b.sha256 AND (i.state IN ('queued', 'running') OR (i.state = 'done' AND i.model = ${model})))
        AND (SELECT count(*) FROM investigations i WHERE i.sha256 = b.sha256 AND i.requested_by = ${AUTO_REQUESTER} AND i.state = 'failed' AND coalesce(i.trace ->> 'quiet', '') <> 'true') < ${AUTO_MAX_FAILURES}
        AND (SELECT count(*) FROM investigations i WHERE i.sha256 = b.sha256 AND i.requested_by = ${AUTO_REQUESTER} AND i.state = 'failed' AND coalesce(i.trace ->> 'quiet', '') = 'true') < ${AUTO_MAX_QUIET_FAILURES}
    `.execute(this.db);
    return rows.rows.map((r) => r.sha256);
  }

  /** Takes the next queued investigation: admin requests first, then automatic ones, each oldest first. */
  async claim(model: string): Promise<InvestigationRow | null> {
    return this.db.transaction().execute(async (trx) => {
      const next = await trx.selectFrom('investigations').select(['id', 'sha256']).where('state', '=', 'queued')
        .orderBy(sql`requested_by = ${AUTO_REQUESTER}`).orderBy('id').limit(1).forUpdate().skipLocked().executeTakeFirst();
      if (!next) return null;
      await trx.updateTable('investigations').set({ state: 'running', model }).where('id', '=', next.id).execute();
      return next;
    });
  }

  async finish(id: number, state: 'done' | 'failed', verdict: unknown, trace: unknown, now: Date): Promise<void> {
    await this.db.updateTable('investigations').set({
      state, verdict: verdict === null ? null : json(verdict), trace: trace === null ? null : json(trace), finished_at: now,
    }).where('id', '=', id).execute();
  }

  /** Investigations that were running when the process stopped go back to the queue. */
  async requeueRunning(): Promise<void> {
    await this.db.updateTable('investigations').set({ state: 'queued' }).where('state', '=', 'running').execute();
  }

  async finishedSince(since: Date): Promise<number> {
    const row = await this.db.selectFrom('investigations').select((eb) => eb.fn.countAll<number>().as('n')).where((eb) => eb.or([eb('finished_at', '>=', since), eb('state', '=', 'running')])).executeTakeFirst();
    return Number(row?.n ?? 0);
  }

  async queuedCount(): Promise<number> {
    const row = await this.db.selectFrom('investigations').select((eb) => eb.fn.countAll<number>().as('n')).where('state', '=', 'queued').executeTakeFirst();
    return Number(row?.n ?? 0);
  }
}
