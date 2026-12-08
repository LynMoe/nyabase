import { sql } from 'kysely';
import { lockBinaryHosts } from './binaries.js';
import type { Db } from './db.js';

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
}

export async function pruneOld(db: Db, now: Date): Promise<PruneResult> {
  const ago = (ms: number): Date => new Date(now.getTime() - ms);
  const requests = await db.deleteFrom('artifact_requests').where('state', '!=', 'pending').where(sql<Date>`coalesce(completed_at, created_at)`, '<', ago(REQUEST_KEEP_MS)).executeTakeFirst();
  const enrollments = await db.deleteFrom('sensor_enrollments').where((eb) => eb.or([
    eb.and([eb('used_at', 'is not', null), eb('used_at', '<', ago(ENROLLMENT_KEEP_MS))]),
    eb('expires_at', '<', ago(ENROLLMENT_KEEP_MS)),
  ])).executeTakeFirst();
  const sensors = await db.deleteFrom('sensors').where('revoked_at', '<', ago(REVOKED_SENSOR_KEEP_MS)).executeTakeFirst();
  // Under the host-record lock: a host evaluation re-adding the binary must not race with its deletion.
  const binaries = await db.transaction().execute(async (trx) => {
    await lockBinaryHosts(trx);
    return trx.deleteFrom('binaries').where('last_seen_at', '<', ago(BINARY_KEEP_MS))
      .where((eb) => eb.not(eb.exists(eb.selectFrom('binary_hosts').select('binary_hosts.sha256').whereRef('binary_hosts.sha256', '=', 'binaries.sha256'))))
      .where((eb) => eb.not(eb.exists(eb.selectFrom('verdicts').select('verdicts.id').whereRef('verdicts.sha256', '=', 'binaries.sha256'))))
      .returning(['sha256', 'artifact_size']).execute();
  });
  return {
    binariesWithArtifact: binaries.filter((b) => b.artifact_size !== null).map((b) => b.sha256),
    binaries: binaries.length,
    requests: Number(requests.numDeletedRows),
    enrollments: Number(enrollments.numDeletedRows),
    sensors: Number(sensors.numDeletedRows),
  };
}
