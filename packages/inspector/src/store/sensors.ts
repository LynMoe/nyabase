import { randomUUID } from 'node:crypto';
import { INSPECTION_SENSOR_ENROLLMENT_TTL_MS, type InspectionSnapshot, type SensorEnrollRequest, type SensorHello } from '@nyabase/common';
import type { Selectable, Transaction } from 'kysely';
import { issueToken, parseToken, secretMatches } from '../service/tokens.js';
import { forgetHost } from './binaries.js';
import type { Database, Db, SensorsTable } from './db.js';
import { json } from './db.js';
import { mergeSnapshots, mergeWindows, startsNewWindow } from '../pipeline/window.js';

export type SensorRow = Selectable<SensorsTable>;

export interface EnrolledSensor {
  sensorId: string;
  credential: string;
  serverId: string;
}

export interface RecordedReport {
  stored: boolean;
  /**
   * Evaluate now instead of when the window's timer is due: `stored` = the evaluated window is waiting for its evaluation (the host's
   * first report, or a boot change closed the previous window).
   */
  flush: 'stored' | null;
  pendingSince: Date | null;
}

const RECEIPT_KEEP_MS = 24 * 60 * 60 * 1000;

/** Host snapshots of live (non-revoked) sensors: the only ones any per-server read may look at. Qualify columns (`host_snapshots.server_id`). */
export function liveSnapshots(db: Db) {
  return db.selectFrom('host_snapshots').innerJoin('sensors', 'sensors.id', 'host_snapshots.sensor_id').where('sensors.revoked_at', 'is', null);
}

/**
 * What ends with a sensor, however it ends (revoked, or replaced by a new enrollment): its raw
 * snapshot (users' command lines), its pending artifact requests, and everything the host's last
 * evaluation said (findings go inactive, the host's rows in `binary_hosts` go, aggregates follow).
 * A new sensor's first snapshot re-creates all of it.
 */
async function endSensor(trx: Transaction<Database>, sensorIds: readonly string[], serverId: string, now: Date): Promise<void> {
  await trx.deleteFrom('host_snapshots').where('sensor_id', 'in', sensorIds).execute();
  await trx.updateTable('artifact_requests').set({ state: 'expired', completed_at: now }).where('sensor_id', 'in', sensorIds).where('state', '=', 'pending').execute();
  await trx.updateTable('findings').set({ active: false }).where('server_id', '=', serverId).where('active', '=', true).execute();
  await forgetHost(trx, serverId);
}

/**
 * The pending window becomes the evaluated one (`snapshot`); `evaluated_at` is cleared so startup and subsequent
 * promotions know the new window is not evaluated yet, while `evaluation` keeps the host's last stored evaluation
 * until the new evaluation replaces it (otherwise another host evaluating during that gap would see an empty
 * triage list and end active flag episodes).
 *
 * Invariant: a window that was never evaluated (`evaluated_at` null: its evaluation is queued, running, or failed) is never thrown away.
 * A report only ever merges into the pending window; promoting while `snapshot` is still unevaluated folds the stored window and
 * the pending one together (same boot), so a failing evaluation makes the next window bigger, not smaller. Only a boot change
 * (a different machine state) starts over.
 */
async function promote(trx: Transaction<Database>, sensorId: string, pending: InspectionSnapshot, samples: number, current: { snapshot: unknown; evaluated_at: Date | null }): Promise<void> {
  const stored = current.evaluated_at === null ? current.snapshot as InspectionSnapshot : null;
  const window = stored && stored.host.bootId === pending.host.bootId ? mergeWindows(stored, pending) : pending;
  await trx.updateTable('host_snapshots').set({
    taken_at: new Date(window.takenAt), snapshot: json(window), evaluated_at: null,
    window_from: new Date(window.window?.from ?? window.takenAt), window_samples: window.window?.samples ?? samples,
    pending_window: null, pending_since: null, pending_samples: 0,
  }).where('sensor_id', '=', sensorId).execute();
}

/** Merges a received snapshot into the sensor's pending window under the row lock (a boot change closes the previous window first). */
async function mergeIntoWindow(trx: Transaction<Database>, sensor: SensorRow, sample: InspectionSnapshot, now: Date): Promise<{ flush: RecordedReport['flush']; pendingSince: Date | null }> {
  const takenAt = new Date(sample.takenAt);
  const row = await trx.selectFrom('host_snapshots').select(['taken_at', 'evaluated_at', 'snapshot', 'pending_window', 'pending_since', 'pending_samples'])
    .where('sensor_id', '=', sensor.id).forUpdate().executeTakeFirst();
  if (!row) {
    // The first report of a sensor is evaluated at once.
    const first = mergeSnapshots(null, sample);
    await trx.insertInto('host_snapshots').values({
      sensor_id: sensor.id, server_id: sensor.server_id, taken_at: takenAt, received_at: now, snapshot: json(first), evaluation: null,
      window_from: takenAt, window_samples: 1,
    }).execute();
    return { flush: 'stored', pendingSince: null };
  }
  let pending = row.pending_window === null ? null : (row.pending_window as InspectionSnapshot);
  let samples = row.pending_samples;
  let since = row.pending_since;
  const newest = pending ? new Date(pending.takenAt) : row.taken_at;
  // A late report (older than what the window already holds) is archived by the caller but not merged.
  if (takenAt.getTime() < newest.getTime()) return { flush: null, pendingSince: since };
  let flush: RecordedReport['flush'] = null;
  if (pending && startsNewWindow(pending, sample)) {
    await promote(trx, sensor.id, pending, samples, row);
    pending = null;
    samples = 0;
    since = null;
    flush = 'stored';
  }
  const merged = mergeSnapshots(pending, sample);
  since ??= now;
  await trx.updateTable('host_snapshots').set({
    received_at: now, pending_window: json(merged), pending_since: since, pending_samples: samples + 1,
  }).where('sensor_id', '=', sensor.id).execute();
  return { flush, pendingSince: since };
}

/** Sensors, their enrollment tokens, report receipts and the latest snapshot per sensor. */
export class SensorStore {
  constructor(private readonly db: Db) {}

  async createEnrollment(serverId: string, createdBy: string, now = new Date()): Promise<{ token: string; expiresAt: Date }> {
    const issued = issueToken('nyie');
    const expiresAt = new Date(now.getTime() + INSPECTION_SENSOR_ENROLLMENT_TTL_MS);
    await this.db.insertInto('sensor_enrollments').values({
      id: issued.id, server_id: serverId, token_sha256: issued.secretSha256, expires_at: expiresAt, created_by: createdBy,
    }).execute();
    return { token: issued.token, expiresAt };
  }

  /** Trades a one-time token for a sensor credential; null for an unknown, used or expired token. */
  async enroll(request: SensorEnrollRequest, now = new Date()): Promise<EnrolledSensor | null> {
    const parsed = parseToken(request.token, 'nyie');
    if (!parsed) return null;
    const row = await this.db.selectFrom('sensor_enrollments').selectAll().where('id', '=', parsed.id).executeTakeFirst();
    if (!row || !secretMatches(parsed.secret, row.token_sha256) || row.used_at !== null || row.expires_at.getTime() <= now.getTime()) return null;
    const sensorId = randomUUID();
    const issued = issueToken('nyis', sensorId);
    return this.db.transaction().execute(async (trx) => {
      // The guard in the UPDATE makes the token one-time even when two requests race.
      const used = await trx.updateTable('sensor_enrollments').set({ used_at: now })
        .where('id', '=', row.id).where('used_at', 'is', null).where('expires_at', '>', now).returning('server_id').executeTakeFirst();
      if (!used) return null;
      const previous = await trx.updateTable('sensors').set({ revoked_at: now }).where('server_id', '=', used.server_id).where('revoked_at', 'is', null).returning('id').execute();
      if (previous.length > 0) await endSensor(trx, previous.map((r) => r.id), used.server_id, now);
      await trx.insertInto('sensors').values({
        id: sensorId, server_id: used.server_id, hostname: request.hostname, sensor_version: request.sensorVersion,
        credential_sha256: issued.secretSha256, enrolled_at: now,
      }).execute();
      return { sensorId, credential: issued.token, serverId: used.server_id };
    });
  }

  /** The live sensor a bearer credential belongs to. */
  async authenticate(credential: string): Promise<SensorRow | null> {
    const parsed = parseToken(credential, 'nyis');
    if (!parsed) return null;
    const row = await this.db.selectFrom('sensors').selectAll().where('id', '=', parsed.id).where('revoked_at', 'is', null).executeTakeFirst();
    return row && secretMatches(parsed.secret, row.credential_sha256) ? row : null;
  }

  /**
   * Stores one report idempotently (`stored: false` = this (sensor, run, seq) was stored before: a retry). A snapshot is merged into
   * the host's pending evaluation window (pipeline/window.ts), not stored over the evaluated one: `flush` says when it must be
   * evaluated now;
   * `pendingSince` is when the pending window started (null = none), for the evaluation timer.
   */
  async recordReport(sensor: SensorRow, input: { runId: string; seq: number; hello: SensorHello; dropped: number; snapshot: InspectionSnapshot | null }, now = new Date()): Promise<RecordedReport> {
    return this.db.transaction().execute(async (trx) => {
      const inserted = await trx.insertInto('report_receipts').values({ sensor_id: sensor.id, run_id: input.runId, seq: input.seq, received_at: now })
        .onConflict((oc) => oc.doNothing()).returning('seq').executeTakeFirst();
      if (!inserted) return { stored: false, flush: null, pendingSince: null };
      await trx.updateTable('sensors').set({
        hostname: input.hello.hostname, sensor_version: input.hello.sensorVersion, dropped: input.dropped, last_report_at: now,
        ...(input.snapshot ? { last_snapshot_at: now } : {}),
      }).where('id', '=', sensor.id).execute();
      if (!input.snapshot) return { stored: true, flush: null, pendingSince: null };
      return { stored: true, ...(await mergeIntoWindow(trx, sensor, input.snapshot, now)) };
    });
  }

  /**
   * Moves the host's pending window to `snapshot` (what the evaluation and every live view read) and clears the evaluation of the
   * previous window. False when there is nothing pending.
   */
  async promotePending(serverId: string): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx.selectFrom('host_snapshots').select(['sensor_id', 'pending_window', 'pending_samples', 'snapshot', 'evaluated_at'])
        .where('server_id', '=', serverId).where('sensor_id', 'in', trx.selectFrom('sensors').select('id').where('revoked_at', 'is', null)).forUpdate().executeTakeFirst();
      if (!row || row.pending_window === null) return false;
      await promote(trx, row.sensor_id, row.pending_window as InspectionSnapshot, row.pending_samples, row);
      return true;
    });
  }

  /** Hosts with a window being collected, with when it started (after a restart their evaluation timers are re-armed from this). */
  async pendingWindows(): Promise<{ serverId: string; pendingSince: Date }[]> {
    const rows = await liveSnapshots(this.db).select(['host_snapshots.server_id', 'host_snapshots.pending_since']).where('host_snapshots.pending_since', 'is not', null).execute();
    return rows.map((r) => ({ serverId: r.server_id, pendingSince: r.pending_since as Date }));
  }

  async pruneReceipts(now = new Date()): Promise<number> {
    const result = await this.db.deleteFrom('report_receipts').where('received_at', '<', new Date(now.getTime() - RECEIPT_KEEP_MS)).executeTakeFirst();
    return Number(result.numDeletedRows);
  }

  async list(): Promise<SensorRow[]> {
    return this.db.selectFrom('sensors').selectAll().where('revoked_at', 'is', null).orderBy('enrolled_at').execute();
  }

  async revoke(id: string, now = new Date()): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const revoked = await trx.updateTable('sensors').set({ revoked_at: now }).where('id', '=', id).where('revoked_at', 'is', null).returning('server_id').executeTakeFirst();
      if (!revoked) return false;
      await endSensor(trx, [id], revoked.server_id, now);
      return true;
    });
  }
}
