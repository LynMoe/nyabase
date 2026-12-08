import { randomUUID } from 'node:crypto';
import { INSPECTION_SENSOR_ENROLLMENT_TTL_MS, type InspectionSnapshot, type SensorEnrollRequest, type SensorHello } from '@nyabase/common';
import type { Selectable, Transaction } from 'kysely';
import { issueToken, parseToken, secretMatches } from '../service/tokens.js';
import { forgetHost } from './binaries.js';
import type { Database, Db, SensorsTable } from './db.js';
import { json } from './db.js';

export type SensorRow = Selectable<SensorsTable>;

export interface EnrolledSensor {
  sensorId: string;
  credential: string;
  serverId: string;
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
   * Stores one report idempotently: false = this (sensor, run, seq) was stored before (a retry).
   * Only the newest snapshot per sensor is kept.
   */
  async recordReport(sensor: SensorRow, input: { runId: string; seq: number; hello: SensorHello; dropped: number; snapshot: InspectionSnapshot | null }, now = new Date()): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const inserted = await trx.insertInto('report_receipts').values({ sensor_id: sensor.id, run_id: input.runId, seq: input.seq, received_at: now })
        .onConflict((oc) => oc.doNothing()).returning('seq').executeTakeFirst();
      if (!inserted) return false;
      await trx.updateTable('sensors').set({
        hostname: input.hello.hostname, sensor_version: input.hello.sensorVersion, dropped: input.dropped, last_report_at: now,
        ...(input.snapshot ? { last_snapshot_at: now } : {}),
      }).where('id', '=', sensor.id).execute();
      if (input.snapshot) {
        const takenAt = new Date(input.snapshot.takenAt);
        await trx.insertInto('host_snapshots').values({
          sensor_id: sensor.id, server_id: sensor.server_id, taken_at: takenAt, received_at: now, snapshot: json(input.snapshot), evaluation: null,
        }).onConflict((oc) => oc.column('sensor_id').doUpdateSet((eb) => ({
          taken_at: eb.ref('excluded.taken_at'), received_at: eb.ref('excluded.received_at'), snapshot: eb.ref('excluded.snapshot'), evaluation: null, evaluated_at: null,
        })).where('host_snapshots.taken_at', '<=', takenAt)).execute();
      }
      return true;
    });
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
