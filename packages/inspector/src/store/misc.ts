import { zInspectionInventory, type InspectionGatewayCaller, type InspectionInventory } from '@nyabase/common';
import type { Db } from './db.js';
import { json } from './db.js';
import { sql, type RawBuilder } from 'kysely';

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
/** An automatic investigation that fails for real (the model gave no usable answer) is not repeated after this many tries... */
export const AUTO_MAX_FAILURES = 2;
/** ...counted over this window, so a binary is not excluded for good by a bad week. */
export const AUTO_FAILURE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Ending quietly (the binary stopped running before its turn) is not the model's failure, but still bounded. */
export const AUTO_MAX_QUIET_FAILURES = 5;

export type InvestigationReason = 'undecided' | 'flagged';

export interface InvestigationRow {
  id: number;
  sha256: string;
  requestedBy: string;
  reason: InvestigationReason;
}

/** Automatic investigations of this binary that failed within the window (`quiet`: ended without a model call), transient failures never counted. */
export function autoFailuresSql(sha: RawBuilder<unknown> | string, quiet: boolean, now: Date): RawBuilder<number> {
  const since = new Date(now.getTime() - AUTO_FAILURE_WINDOW_MS);
  const column = typeof sha === 'string' ? sql.ref(sha) : sha;
  return sql<number>`(SELECT count(*) FROM investigations fi WHERE fi.sha256 = ${column} AND fi.requested_by = ${AUTO_REQUESTER} AND fi.state = 'failed'
    AND fi.finished_at >= ${since} AND coalesce(fi.trace ->> 'transient', '') <> 'true' AND (coalesce(fi.trace ->> 'quiet', '') = 'true') = ${quiet})`;
}

/** The model investigation queue. */
export class InvestigationStore {
  constructor(private readonly db: Db) {}

  /** Queues a binary unless it is already queued or running. */
  async enqueue(sha256: string, requestedBy: string, reason: InvestigationReason = 'undecided'): Promise<boolean> {
    const row = await this.db.insertInto('investigations').values({ sha256, state: 'queued', requested_by: requestedBy, reason })
      .onConflict((oc) => oc.column('sha256').where('state', 'in', ['queued', 'running']).doNothing()).returning('id').executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Of these shas, the ones the model should look at by itself: facts settled (analyzed or unavailable), no deciding
   * verdict, no suggestion and no finished investigation by `model`, not already queued or running (unless `allowOpen`:
   * re-checking a row that is itself queued), and fewer than `AUTO_MAX_FAILURES` failed automatic investigations in the
   * last `AUTO_FAILURE_WINDOW_MS` (`AUTO_MAX_QUIET_FAILURES` for the "not running" ones). Transient failures (gateway down,
   * timeout, 429) never count. One query for the whole list: every host evaluation asks it.
   */
  async autoCandidates(shas: readonly string[], model: string, now: Date = new Date(), allowOpen = false): Promise<string[]> {
    if (shas.length === 0) return [];
    const counted = (quiet: boolean): RawBuilder<number> => autoFailuresSql('b.sha256', quiet, now);
    const rows = await sql<{ sha256: string }>`
      SELECT b.sha256 FROM binaries b
      WHERE b.sha256 = ANY(${[...shas]}::text[]) AND b.facts_state IN ('analyzed', 'unavailable')
        AND NOT EXISTS (SELECT 1 FROM verdicts v WHERE v.sha256 = b.sha256 AND v.revoked_at IS NULL AND (v.by IN ('human', 'image') OR (v.by = 'model' AND v.producer = ${model})))
        AND NOT EXISTS (SELECT 1 FROM investigations i WHERE i.sha256 = b.sha256 AND ((i.state IN ('queued', 'running') AND NOT ${allowOpen}) OR (i.state = 'done' AND i.model = ${model})))
        AND ${counted(false)} < ${AUTO_MAX_FAILURES}
        AND ${counted(true)} < ${AUTO_MAX_QUIET_FAILURES}
    `.execute(this.db);
    return rows.rows.map((r) => r.sha256);
  }

  /**
   * Flagged plain binaries the model should look at once per flag episode: flagged in a live evaluation (`binaries.flagged_since`), facts settled,
   * not decided by a human, not queued / running, and no `flagged` investigation of this episode finished (transient and quiet endings do not count),
   * within the same automatic failure limits as `autoCandidates`. `allowOpen`: re-checking a row that is itself queued.
   */
  async flaggedCandidates(shas: readonly string[], now: Date = new Date(), allowOpen = false): Promise<string[]> {
    if (shas.length === 0) return [];
    const rows = await sql<{ sha256: string }>`
      SELECT b.sha256 FROM binaries b
      WHERE b.sha256 = ANY(${[...shas]}::text[]) AND b.flagged_since IS NOT NULL AND b.facts_state IN ('analyzed', 'unavailable')
        AND NOT EXISTS (SELECT 1 FROM verdicts v WHERE v.sha256 = b.sha256 AND v.revoked_at IS NULL AND v.by = 'human')
        AND NOT EXISTS (SELECT 1 FROM investigations i WHERE i.sha256 = b.sha256 AND (
          (i.state IN ('queued', 'running') AND NOT ${allowOpen})
          OR (i.reason = 'flagged' AND i.state IN ('done', 'failed') AND i.finished_at >= b.flagged_since
              AND coalesce(i.trace ->> 'transient', '') <> 'true' AND coalesce(i.trace ->> 'quiet', '') <> 'true')))
        AND ${autoFailuresSql('b.sha256', false, now)} < ${AUTO_MAX_FAILURES}
        AND ${autoFailuresSql('b.sha256', true, now)} < ${AUTO_MAX_QUIET_FAILURES}
    `.execute(this.db);
    return rows.rows.map((r) => r.sha256);
  }

  /** Takes the next queued investigation: admin requests first, then automatic ones, each oldest first. */
  async claim(model: string): Promise<InvestigationRow | null> {
    return this.db.transaction().execute(async (trx) => {
      const next = await trx.selectFrom('investigations').select(['id', 'sha256', 'requested_by', 'reason']).where('state', '=', 'queued')
        .orderBy(sql`requested_by = ${AUTO_REQUESTER}`).orderBy('id').limit(1).forUpdate().skipLocked().executeTakeFirst();
      if (!next) return null;
      await trx.updateTable('investigations').set({ state: 'running', model }).where('id', '=', next.id).execute();
      return { id: next.id, sha256: next.sha256, requestedBy: next.requested_by, reason: next.reason };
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

  /**
   * Investigations that count against the hourly cap: running ones, and finished ones that cost the model something. Ones that
   * ended without a model call (`quiet`: the binary stopped running or was decided meanwhile) and transient failures that spent
   * no tokens (gateway down, rejected before any answer) are free.
   */
  async finishedSince(since: Date): Promise<number> {
    const row = await sql<{ n: string }>`
      SELECT count(*) AS n FROM investigations
      WHERE (state = 'running' OR finished_at >= ${since})
        AND coalesce(trace ->> 'quiet', '') <> 'true'
        AND NOT (coalesce(trace ->> 'transient', '') = 'true' AND coalesce((trace ->> 'promptTokens')::bigint, 0) = 0 AND coalesce((trace ->> 'completionTokens')::bigint, 0) = 0)`.execute(this.db);
    return Number(row.rows[0]?.n ?? 0);
  }

  async queuedCount(): Promise<number> {
    const row = await this.db.selectFrom('investigations').select((eb) => eb.fn.countAll<number>().as('n')).where('state', '=', 'queued').executeTakeFirst();
    return Number(row?.n ?? 0);
  }
}
