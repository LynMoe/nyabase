import { sql, type ExpressionBuilder } from 'kysely';
import { lockBinaryHosts } from './binaries.js';
import type { Database, Db } from './db.js';
import type { RecordSink } from './record-sink.js';

/*
 * Retention of rows nothing reads any more. Findings and receipts are pruned by their own stores.
 * Foreign keys: report_receipts, host_snapshots and artifact_requests cascade from sensors,
 * binary_hosts from binaries; verdicts and investigations are keyed by sha256 without a reference,
 * so a binary with a verdict is simply kept.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
export const BINARY_KEEP_MS = 30 * DAY_MS;
export const REQUEST_KEEP_MS = 7 * DAY_MS;
export const ENROLLMENT_KEEP_MS = 7 * DAY_MS;
export const REVOKED_SENSOR_KEEP_MS = 30 * DAY_MS;

export interface PruneResult {
  /** Deleted binaries that had a stored artifact (the caller removes the files). */
  binariesWithArtifact: string[];
  binaries: number;
  requests: number;
  enrollments: number;
  sensors: number;
  /** Row classes whose archive write failed: nothing of them was deleted this round (the error text per class). */
  archiveFailures: { type: string; error: string }[];
}

const BATCH = 500;

/**
 * Deletes what nothing reads any more. With a `sink`, binaries and artifact requests are archived (whole rows) before they are
 * deleted, and only archived rows are deleted; a failing archive skips that class this round. Enrollments and revoked sensors
 * hold credential hashes and are not records: they are deleted without archiving.
 */
export async function pruneOld(db: Db, now: Date, sink?: RecordSink): Promise<PruneResult> {
  const ago = (ms: number): Date => new Date(now.getTime() - ms);
  const failures: PruneResult['archiveFailures'] = [];
  const guarded = async <T>(type: string, empty: T, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (!sink) throw error;
      failures.push({ type, error: error instanceof Error ? error.message : String(error) });
      return empty;
    }
  };

  const requests = await guarded('artifact_request', 0, async () => {
    const stale = (eb: ExpressionBuilder<Database, 'artifact_requests'>) => eb.and([eb('state', '!=', 'pending'), eb(sql<Date>`coalesce(completed_at, created_at)`, '<', ago(REQUEST_KEEP_MS))]);
    if (!sink) return Number((await db.deleteFrom('artifact_requests').where(stale).executeTakeFirst()).numDeletedRows);
    let deleted = 0;
    for (;;) {
      const rows = await db.selectFrom('artifact_requests').selectAll().where(stale).orderBy('id').limit(BATCH).execute();
      if (rows.length === 0) return deleted;
      await sink.archive('artifact_request', rows, now);
      deleted += Number((await db.deleteFrom('artifact_requests').where('id', 'in', rows.map((r) => r.id)).where(stale).executeTakeFirst()).numDeletedRows);
      if (rows.length < BATCH) return deleted;
    }
  });
  const enrollments = await db.deleteFrom('sensor_enrollments').where((eb) => eb.or([
    eb.and([eb('used_at', 'is not', null), eb('used_at', '<', ago(ENROLLMENT_KEEP_MS))]),
    eb('expires_at', '<', ago(ENROLLMENT_KEEP_MS)),
  ])).executeTakeFirst();
  const sensors = await db.deleteFrom('sensors').where('revoked_at', '<', ago(REVOKED_SENSOR_KEEP_MS)).executeTakeFirst();
  const binaries = await guarded('binary', [] as { sha256: string; artifact_size: number | null }[], async () => {
    const out: { sha256: string; artifact_size: number | null }[] = [];
    for (;;) {
      // Under the host-record lock: a host evaluation re-adding the binary must not race with its deletion.
      const batch = await db.transaction().execute(async (trx) => {
        await lockBinaryHosts(trx);
        const unused = (eb: ExpressionBuilder<Database, 'binaries'>) => eb.and([
          eb('last_seen_at', '<', ago(BINARY_KEEP_MS)),
          eb.not(eb.exists(eb.selectFrom('binary_hosts').select('binary_hosts.sha256').whereRef('binary_hosts.sha256', '=', 'binaries.sha256'))),
          eb.not(eb.exists(eb.selectFrom('verdicts').select('verdicts.id').whereRef('verdicts.sha256', '=', 'binaries.sha256'))),
        ]);
        if (!sink) return trx.deleteFrom('binaries').where(unused).returning(['sha256', 'artifact_size']).execute();
        const rows = await trx.selectFrom('binaries').selectAll().where(unused).orderBy('sha256').limit(BATCH).execute();
        if (rows.length === 0) return [];
        await sink.archive('binary', rows, now);
        return trx.deleteFrom('binaries').where('sha256', 'in', rows.map((r) => r.sha256)).where(unused).returning(['sha256', 'artifact_size']).execute();
      });
      out.push(...batch);
      if (!sink || batch.length === 0) return out;
    }
  });
  return {
    binariesWithArtifact: binaries.filter((b) => b.artifact_size !== null).map((b) => b.sha256),
    binaries: binaries.length,
    requests,
    enrollments: Number(enrollments.numDeletedRows),
    sensors: Number(sensors.numDeletedRows),
    archiveFailures: failures,
  };
}
