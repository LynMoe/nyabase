import { zInspectionInventory, type InspectionGatewayCaller, type InspectionInventory } from '@nyabase/common';
import type { Db } from './db.js';
import { json } from './db.js';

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

  /** Takes the oldest queued investigation. */
  async claim(model: string): Promise<InvestigationRow | null> {
    return this.db.transaction().execute(async (trx) => {
      const next = await trx.selectFrom('investigations').select(['id', 'sha256']).where('state', '=', 'queued').orderBy('id').limit(1).forUpdate().skipLocked().executeTakeFirst();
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
