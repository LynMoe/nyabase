import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import {
  INSPECTION_SENSOR_ARTIFACT_MAX_BYTES, INSPECTION_SENSOR_REPORT_MAX_BYTES,
  zSensorEnrollRequest, zSensorReport,
  type SensorEnrollResponse, type SensorReportResponse,
} from '@nyabase/common';
import type { ZodType } from 'zod';
import type { BinaryStore } from '../store/binaries.js';
import type { ArtifactRequestStore } from '../store/requests.js';
import type { SensorRow, SensorStore } from '../store/sensors.js';
import type { ArtifactStore } from './artifact-store.js';
import { HttpError, bearerOf, readJsonBody, saveBody, sendError, sendJson, sendNoContent } from './http-util.js';
import { errorText, type Log } from './log.js';
import type { ReportedSample } from './processing.js';

/*
 * The sensor-facing HTTP API (common/src/protocol/inspection-sensor.ts). Plain HTTP: TLS is
 * terminated by the reverse proxy in front. Enrollment is one-time per token; every other request
 * is a bearer `nyis.<id>.<secret>`.
 */

export interface SensorApiDeps {
  sensors: SensorStore;
  requests: ArtifactRequestStore;
  binaries: BinaryStore;
  artifacts: ArtifactStore;
  log: Log;
  intervalSeconds: number;
  pendingIntervalSeconds: number;
  maxArtifactBytes: number;
  reportMaxBytes?: number;
  uploadMaxBytes?: number;
  /** A snapshot was stored (merged into the host's evaluation window) for this server. */
  onSnapshot: (sample: ReportedSample) => void;
  /** Artifacts were stored: wake the analyzer and the retention sweep. */
  onArtifacts: () => void;
  now?: () => Date;
}

const ENROLL_MAX_BYTES = 64 * 1024;
const ARTIFACT_PATH = /^\/api\/sensor\/artifacts\/([0-9a-f-]{36})$/;

function parse<T>(schema: ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new HttpError(400, 'INVALID_REQUEST', `${issue?.path.join('.') || '(body)'}: ${issue?.message ?? 'invalid'}`);
}

export class SensorApi {
  private server: Server | null = null;

  constructor(private readonly deps: SensorApiDeps) {}

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  async listen(port: number, address: string): Promise<AddressInfo> {
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    // Uploads of hundreds of MiB over slow links must not be cut by the default socket timeouts.
    server.requestTimeout = 0;
    server.headersTimeout = 30_000;
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, address, () => resolve());
    });
    return server.address() as AddressInfo;
  }

  /** Stops accepting connections and waits for the in-flight requests. */
  async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections();
    });
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      if (req.method === 'GET' && path === '/healthz') return sendJson(res, 200, { ok: true });
      if (req.method === 'POST' && path === '/api/sensor/enroll') return await this.enroll(req, res);
      if (req.method === 'POST' && path === '/api/sensor/report') return await this.report(req, res);
      const upload = req.method === 'PUT' ? ARTIFACT_PATH.exec(path) : null;
      if (upload) return await this.upload(req, res, upload[1] as string);
      throw new HttpError(404, 'NOT_FOUND', 'no such endpoint');
    } catch (error) {
      if (error instanceof HttpError) return sendError(res, error);
      this.deps.log(`sensor api: ${req.method} ${req.url}: ${errorText(error)}`);
      sendError(res, new HttpError(500, 'INTERNAL', 'internal error'));
    }
  }

  private async authenticate(req: IncomingMessage): Promise<SensorRow> {
    const credential = bearerOf(req);
    const sensor = credential ? await this.deps.sensors.authenticate(credential) : null;
    if (!sensor) throw new HttpError(401, 'UNAUTHORIZED', 'unknown or revoked sensor credential');
    return sensor;
  }

  private async enroll(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const request = parse(zSensorEnrollRequest, await readJsonBody(req, ENROLL_MAX_BYTES));
    const enrolled = await this.deps.sensors.enroll(request, this.now());
    if (!enrolled) throw new HttpError(401, 'ENROLLMENT_REJECTED', 'the enrollment token is unknown, used or expired');
    const body: SensorEnrollResponse = { sensorId: enrolled.sensorId, credential: enrolled.credential, attributionKey: `nyabase:${enrolled.serverId}` };
    this.deps.log(`sensor ${enrolled.sensorId} enrolled for server ${enrolled.serverId} (${request.hostname})`);
    sendJson(res, 200, body);
  }

  private async report(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sensor = await this.authenticate(req);
    const report = parse(zSensorReport, await readJsonBody(req, this.deps.reportMaxBytes ?? INSPECTION_SENSOR_REPORT_MAX_BYTES));
    const receivedAt = this.now();
    const recorded = await this.deps.sensors.recordReport(sensor, report, receivedAt);
    // A retried report was stored the first time: answer it the same way, without handling it again.
    if (recorded.stored && report.snapshot) {
      this.deps.onSnapshot({ serverId: sensor.server_id, sensorId: sensor.id, snapshot: report.snapshot, receivedAt, flush: recorded.flush, pendingSince: recorded.pendingSince });
    }
    const requests = await this.deps.requests.pendingFor(sensor.id);
    const body: SensorReportResponse = {
      requests,
      nextReportInSeconds: requests.length > 0 ? this.deps.pendingIntervalSeconds : this.deps.intervalSeconds,
    };
    sendJson(res, 200, body);
  }

  private async upload(req: IncomingMessage, res: ServerResponse, requestId: string): Promise<void> {
    const sensor = await this.authenticate(req);
    const request = await this.deps.requests.find(requestId, sensor.id);
    if (!request) throw new HttpError(404, 'NOT_FOUND', 'no such artifact request');
    if (request.state !== 'pending') {
      // Answered (or expired) already: a retry of a finished upload is harmless.
      req.resume();
      return sendNoContent(res);
    }
    const tarFile = this.deps.artifacts.newTmpPath();
    try {
      await saveBody(req, tarFile, this.deps.uploadMaxBytes ?? INSPECTION_SENSOR_ARTIFACT_MAX_BYTES);
      const wanted = new Set(request.items.map((i) => i.sha256));
      let ingested;
      try {
        ingested = await this.deps.artifacts.ingestTar(tarFile, wanted, this.deps.maxArtifactBytes);
      } catch (error) {
        throw new HttpError(400, 'BAD_TAR', `cannot read the upload: ${errorText(error)}`);
      }
      const now = this.now();
      for (const item of ingested.stored) await this.deps.binaries.storeArtifact(item.sha256, item.size, now, item.storedBytes);
      if (ingested.missing.length > 0) {
        const reason = ingested.errors && ingested.errors.length > 0 ? `sensor: ${JSON.stringify(ingested.errors).slice(0, 300)}` : 'not delivered by the sensor';
        await this.deps.binaries.fetchFailed(ingested.missing, reason, now);
      }
      await this.deps.requests.complete(request.id, 'done', ingested.errors, now);
      if (ingested.stored.length > 0) this.deps.onArtifacts();
      sendNoContent(res);
    } finally {
      await rm(tarFile, { force: true });
    }
  }
}
