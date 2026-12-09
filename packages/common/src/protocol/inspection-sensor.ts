import { z } from 'zod';
import { zInspectionArtifactRequest, zInspectionSnapshot } from './inspection-observation.js';

/*
 * Sensor ↔ inspector (design doc "nyabase 容器巡查系统设计", 接口契约 / 观测协议).
 * The sensor connects out over HTTPS (a private CA allowed); the inspector
 * never connects to a host. JSON bodies, optionally `Content-Encoding: gzip`.
 *
 * Enrollment: an admin creates a one-time token for one nyabase server
 * (`nyie.<id>.<secret>`, valid INSPECTION_SENSOR_ENROLLMENT_TTL_MS). The sensor
 * trades it once:
 *   POST /api/sensor/enroll   SensorEnrollRequest → SensorEnrollResponse
 * Only sha256(secret) is stored, for tokens and credentials alike. The sensor
 * keeps the credential in a 0600 file.
 *
 * Every later request carries `Authorization: Bearer nyis.<sensorId>.<secret>`:
 *   POST /api/sensor/report                 SensorReport → SensorReportResponse
 *   PUT  /api/sensor/artifacts/<requestId>  a tar exactly as `nyabase-sensor fetch` writes it → 204
 *
 * Reports are numbered per sensor process: `runId` is random per start, `seq`
 * counts from 1. The inspector stores (sensorId, runId, seq) idempotently, so
 * a 2xx means stored and a retried report is harmless. Unsent reports wait in
 * a bounded outbox (snapshots are dropped oldest first; `dropped` counts them
 * since the run started) and are retried with backoff; snapshotting never
 * waits for the network.
 */

export const INSPECTION_SENSOR_PROTOCOL_VERSION = 1;
export const INSPECTION_SENSOR_ENROLLMENT_TTL_MS = 24 * 60 * 60 * 1000;
/** Upper bound of one report body after decompression. */
export const INSPECTION_SENSOR_REPORT_MAX_BYTES = 32 * 1024 * 1024;
/** Upper bound of one artifact upload (a tar of up to INSPECTION_SENSOR_FETCH_MAX_ITEMS executables). */
export const INSPECTION_SENSOR_ARTIFACT_MAX_BYTES = 768 * 1024 * 1024;
export const INSPECTION_SENSOR_FETCH_MAX_ITEMS = 16;
/** Bounds of the cadence the inspector may ask for. */
export const INSPECTION_SENSOR_MIN_INTERVAL_S = 10;
export const INSPECTION_SENSOR_MAX_INTERVAL_S = 3600;

export const SensorCapability = {
  /** Process and netns snapshots from /proc. */
  Proc: 'proc',
  /** Executables read through /proc/<pid>/exe on request. */
  Artifact: 'artifact',
} as const;
export type SensorCapability = typeof SensorCapability[keyof typeof SensorCapability];

const zHostText = z.string().min(1).max(256);

export const zSensorEnrollRequest = z.object({
  token: z.string().regex(/^nyie\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{20,128}$/),
  hostname: zHostText,
  bootId: zHostText,
  sensorVersion: zHostText,
}).strict();
export type SensorEnrollRequest = z.infer<typeof zSensorEnrollRequest>;

export const zSensorEnrollResponse = z.object({
  sensorId: z.string().uuid(),
  credential: z.string().regex(/^nyis\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{20,128}$/),
  /** The workload provider and host this sensor reports for, e.g. "nyabase:<serverId>". */
  attributionKey: zHostText,
}).strict();
export type SensorEnrollResponse = z.infer<typeof zSensorEnrollResponse>;

export const zSensorHello = z.object({
  protocolVersion: z.literal(INSPECTION_SENSOR_PROTOCOL_VERSION),
  sensorVersion: zHostText,
  hostname: zHostText,
  bootId: zHostText,
  capabilities: z.array(z.enum(['proc', 'artifact'])).max(16),
}).strict();
export type SensorHello = z.infer<typeof zSensorHello>;

export const zSensorReport = z.object({
  runId: z.string().uuid(),
  seq: z.number().int().positive(),
  hello: zSensorHello,
  /** Snapshots dropped from the outbox since this run started (a coverage metric). */
  dropped: z.number().int().nonnegative(),
  /** Null when the report is only a heartbeat (nothing new to send). */
  snapshot: zInspectionSnapshot.nullable(),
}).strict();
export type SensorReport = z.infer<typeof zSensorReport>;

export const zSensorArtifactFetchRequest = z.object({
  id: z.string().uuid(),
  kind: z.literal('artifact.fetch'),
  items: z.array(zInspectionArtifactRequest).min(1).max(INSPECTION_SENSOR_FETCH_MAX_ITEMS),
}).strict();

/** On-demand, read-only requests; a sensor ignores kinds it does not know. */
export const zSensorRequest = zSensorArtifactFetchRequest;
export type SensorRequest = z.infer<typeof zSensorRequest>;

export const zSensorReportResponse = z.object({
  requests: z.array(zSensorRequest).max(16),
  /** When to send the next report; the sensor clamps it to the bounds above. */
  nextReportInSeconds: z.number().int().min(INSPECTION_SENSOR_MIN_INTERVAL_S).max(INSPECTION_SENSOR_MAX_INTERVAL_S),
}).strict();
export type SensorReportResponse = z.infer<typeof zSensorReportResponse>;
