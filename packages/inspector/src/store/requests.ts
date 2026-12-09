import { randomUUID } from 'node:crypto';
import { zInspectionArtifactRequest, zSensorArtifactFetchRequest, type InspectionArtifactRequest, type SensorRequest } from '@nyabase/common';
import { z } from 'zod';
import type { Db } from './db.js';
import { json } from './db.js';

const zItems = z.array(zInspectionArtifactRequest);

export interface OpenRequest {
  id: string;
  sensorId: string;
  items: InspectionArtifactRequest[];
  createdAt: Date;
}

/** Artifact requests to sensors: at most one outstanding per sensor (unique index). */
export class ArtifactRequestStore {
  constructor(private readonly db: Db) {}

  /** Creates the sensor's request unless one is already outstanding. Returns it, or null. */
  async create(sensorId: string, items: readonly InspectionArtifactRequest[], now: Date): Promise<OpenRequest | null> {
    const id = randomUUID();
    const row = await this.db.insertInto('artifact_requests').values({ id, sensor_id: sensorId, items: json(items), state: 'pending', created_at: now })
      .onConflict((oc) => oc.column('sensor_id').where('state', '=', 'pending').doNothing()).returning('id').executeTakeFirst();
    return row ? { id, sensorId, items: [...items], createdAt: now } : null;
  }

  async open(sensorId: string): Promise<OpenRequest | null> {
    const row = await this.db.selectFrom('artifact_requests').selectAll().where('sensor_id', '=', sensorId).where('state', '=', 'pending').executeTakeFirst();
    if (!row) return null;
    const items = zItems.safeParse(row.items);
    return items.success ? { id: row.id, sensorId, items: items.data, createdAt: row.created_at } : null;
  }

  async find(id: string, sensorId: string): Promise<(OpenRequest & { state: 'pending' | 'done' | 'expired' }) | null> {
    const row = await this.db.selectFrom('artifact_requests').selectAll().where('id', '=', id).where('sensor_id', '=', sensorId).executeTakeFirst();
    if (!row) return null;
    return { id: row.id, sensorId, items: zItems.catch([]).parse(row.items), createdAt: row.created_at, state: row.state };
  }

  /** The wire form for a report response. */
  async pendingFor(sensorId: string): Promise<SensorRequest[]> {
    const open = await this.open(sensorId);
    return open ? [zSensorArtifactFetchRequest.parse({ id: open.id, kind: 'artifact.fetch', items: open.items })] : [];
  }

  async complete(id: string, state: 'done' | 'expired', errors: unknown, now: Date): Promise<boolean> {
    const result = await this.db.updateTable('artifact_requests').set({ state, completed_at: now, errors: errors === null ? null : json(errors) })
      .where('id', '=', id).where('state', '=', 'pending').executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  /** Requests older than `olderThan` that nobody answered (the sensor is gone or the process died). */
  async expireStale(olderThan: Date, now: Date): Promise<OpenRequest[]> {
    const rows = await this.db.updateTable('artifact_requests').set({ state: 'expired', completed_at: now })
      .where('state', '=', 'pending').where('created_at', '<', olderThan).returning(['id', 'sensor_id', 'items', 'created_at']).execute();
    return rows.map((r) => ({ id: r.id, sensorId: r.sensor_id, items: zItems.catch([]).parse(r.items), createdAt: r.created_at }));
  }

  async pendingCount(): Promise<number> {
    const row = await this.db.selectFrom('artifact_requests').select((eb) => eb.fn.countAll<number>().as('n')).where('state', '=', 'pending').executeTakeFirst();
    return Number(row?.n ?? 0);
  }

  async sensorsWithPending(): Promise<Set<string>> {
    return new Set((await this.db.selectFrom('artifact_requests').select('sensor_id').where('state', '=', 'pending').execute()).map((r) => r.sensor_id));
  }
}
