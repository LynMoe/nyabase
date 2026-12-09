import {
  GatewayTimeoutException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type * as http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import {
  INSPECTION_CONTROL_MAX_FRAME_BYTES,
  INSPECTION_CONTROL_PATH,
  INSPECTION_CONTROL_VERSION,
  INSPECTION_GATEWAY_MAX_RESPONSE_BYTES,
  INSPECTION_GATEWAY_TIMEOUT_MS,
  INSPECTOR_TIMEOUT_CODE,
  INSPECTOR_UNAVAILABLE_CODE,
  zInspectionControlHello,
  zInspectionGatewayResponse,
  type InspectionGatewayRequest,
} from '@nyabase/common';
import { ProxyControlHeartbeat } from '../proxy-snapshots/proxy-control-heartbeat.js';
import { ProxySnapshotNotifierService } from '../proxy-snapshots/proxy-snapshot-notifier.service.js';
import { NyabaseConfigService } from '../platform/config/nyabase-config.service.js';
import { configuredProxyTokenDigest, hasValidBearerToken } from '../platform/proxy-bearer-auth.js';
import { InspectionInventoryService } from './inspection-inventory.service.js';

/** An inspector that has not said hello by then is dropped. */
export const INSPECTOR_HELLO_DEADLINE_MS = 15_000;
/** Connections that are authenticated but have not said hello yet. */
export const MAX_PENDING_INSPECTOR_CONNECTIONS = 4;
/** One retry of a failed inventory read; later changes trigger their own. */
export const INSPECTOR_INVENTORY_RETRY_MS = 5_000;

export const INSPECTOR_CLOSE_PROTOCOL = 4400;
export const INSPECTOR_CLOSE_REPLACED = 4409;
export const INSPECTOR_CLOSE_VERSION = 4426;

const zFrame = z.object({
  ts: z.number(),
  kind: z.string().min(1).max(64),
  payload: z.unknown(),
}).strict();

export interface InspectorGatewayResult {
  status: number;
  body: unknown;
}

interface Connection {
  readonly ws: WebSocket;
  admitted: boolean;
  /** Content key of the last inventory sent on this connection. */
  lastInventoryKey: string | null;
  helloTimer: NodeJS.Timeout | null;
}

interface PendingRequest {
  readonly connection: Connection;
  readonly timer: NodeJS.Timeout;
  resolve(result: InspectorGatewayResult): void;
  reject(error: unknown): void;
}

function unavailable(message: string): ServiceUnavailableException {
  return new ServiceUnavailableException({ code: INSPECTOR_UNAVAILABLE_CODE, message });
}

/**
 * The container inspector's control link. The inspector connects in (the
 * Backend never connects out) with `Authorization: Bearer <inspector.token>`;
 * without a configured token the endpoint is closed and the gateway answers
 * 503. Over the link the Backend sends the inventory and forwards the admin
 * API; it never interprets what the inspector answers.
 */
@Injectable()
export class InspectorGateway implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InspectorGateway.name);
  private wss: WebSocketServer | null = null;
  private readonly connections = new Set<Connection>();
  private active: Connection | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly expectedTokenDigest: Buffer | null;
  private readonly heartbeat = new ProxyControlHeartbeat(
    () => [...this.connections].map((connection) => connection.ws),
  );
  private inventoryRevision = 0;
  private inventoryInFlight: Promise<void> | null = null;
  private inventoryDirty = false;
  private inventoryRetryTimer: NodeJS.Timeout | null = null;
  /** The one retry after a failed read is spent; the next signal (sendInventory) earns another. */
  private inventoryRetrySpent = false;
  private unregisterListener: (() => void) | null = null;
  private destroyed = false;

  constructor(
    private readonly inventory: InspectionInventoryService,
    private readonly notifier: ProxySnapshotNotifierService,
    config: NyabaseConfigService,
  ) {
    const token = config.get<string>('inspector.token');
    this.expectedTokenDigest = token === ''
      ? null
      : configuredProxyTokenDigest(token, 'inspector.token');
  }

  /** Whether an inspector token is configured; without one the module is inert. */
  get enabled(): boolean {
    return this.expectedTokenDigest !== null;
  }

  onModuleInit(): void {
    this.unregisterListener = this.notifier.register('inspection', () => this.sendInventory());
    this.heartbeat.start();
  }

  attachToHttpServer(server: http.Server): void {
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: INSPECTION_CONTROL_MAX_FRAME_BYTES,
      perMessageDeflate: false,
    });
    server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head) => {
      if (req.url?.split('?')[0] !== INSPECTION_CONTROL_PATH) return;
      if (this.destroyed || !this.expectedTokenDigest) return refuse(socket, 503, 'Service Unavailable');
      if (!hasValidBearerToken(req, this.expectedTokenDigest)) return refuse(socket, 401, 'Unauthorized');
      if (this.pendingConnectionCount() >= MAX_PENDING_INSPECTOR_CONNECTIONS) {
        return refuse(socket, 503, 'Service Unavailable');
      }
      try {
        this.wss!.handleUpgrade(req, socket, head, (ws) => this.wss!.emit('connection', ws, req));
      } catch (error) {
        this.logger.warn(`Inspector WebSocket upgrade failed: ${errorMessage(error)}`);
        socket.destroy();
      }
    });
    this.wss.on('connection', (ws) => this.accept(ws));
    this.logger.log(this.enabled
      ? `Inspector control link ready at ${INSPECTION_CONTROL_PATH}`
      : 'inspector.token (INSPECTOR_TOKEN) is not set: the inspector control link and gateway are off');
  }

  async onModuleDestroy(): Promise<void> {
    this.destroyed = true;
    this.heartbeat.stop();
    this.unregisterListener?.();
    this.unregisterListener = null;
    if (this.inventoryRetryTimer) clearTimeout(this.inventoryRetryTimer);
    this.inventoryRetryTimer = null;
    this.failPending(null, 'Backend shutting down');
    for (const connection of this.connections) {
      if (connection.helloTimer) clearTimeout(connection.helloTimer);
      try {
        connection.ws.close(1001, 'backend shutting down');
      } catch {
        connection.ws.terminate();
      }
    }
    this.connections.clear();
    this.active = null;
    this.wss?.close();
    await Promise.resolve();
  }

  /** Whether an inspector is connected and has said hello. */
  get connected(): boolean {
    return this.active !== null && this.active.ws.readyState === WebSocket.OPEN;
  }

  /**
   * Forwards one admin API call and waits for the inspector's answer.
   * 503 `INSPECTOR_UNAVAILABLE` without an inspector (also when it goes away
   * meanwhile), 504 `INSPECTOR_TIMEOUT` after `INSPECTION_GATEWAY_TIMEOUT_MS`.
   */
  request(
    call: Omit<InspectionGatewayRequest, 'id'>,
    timeoutMs: number = INSPECTION_GATEWAY_TIMEOUT_MS,
  ): Promise<InspectorGatewayResult> {
    const connection = this.active;
    if (this.destroyed || !this.enabled || !connection || connection.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(unavailable('No inspector is connected'));
    }
    const id = randomUUID();
    const encoded = JSON.stringify({ ts: Date.now(), kind: 'gateway.request', payload: { id, ...call } });
    return new Promise<InspectorGatewayResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new GatewayTimeoutException({
          code: INSPECTOR_TIMEOUT_CODE,
          message: 'The inspector did not answer in time',
        }));
      }, timeoutMs);
      this.pending.set(id, { connection, timer, resolve, reject });
      connection.ws.send(encoded, (error) => {
        if (!error) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(unavailable('The inspector connection failed'));
        connection.ws.terminate();
      });
    });
  }

  /**
   * Sends the inventory to the admitted inspector, coalesced: one read at a
   * time, and a change that arrives during a read starts one more afterwards.
   * Unchanged content is not sent twice on one connection.
   */
  sendInventory(): Promise<void> {
    this.inventoryRetrySpent = false;
    return this.requestInventory();
  }

  private requestInventory(): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    this.inventoryDirty = true;
    if (this.inventoryInFlight) return this.inventoryInFlight;
    const run = this.flushInventory().finally(() => {
      if (this.inventoryInFlight === run) this.inventoryInFlight = null;
    });
    this.inventoryInFlight = run;
    return run;
  }

  private async flushInventory(): Promise<void> {
    while (this.inventoryDirty && !this.destroyed) {
      this.inventoryDirty = false;
      const connection = this.active;
      if (!connection || connection.ws.readyState !== WebSocket.OPEN) continue;
      try {
        const snapshot = await this.inventory.read();
        const target = this.active;
        if (this.destroyed || !target || target.ws.readyState !== WebSocket.OPEN) continue;
        if (target.lastInventoryKey === snapshot.key) continue;
        const payload = snapshot.stamp(this.inventoryRevision + 1);
        const encoded = JSON.stringify({ ts: Date.now(), kind: 'inventory', payload });
        if (Buffer.byteLength(encoded) > INSPECTION_CONTROL_MAX_FRAME_BYTES) {
          this.logger.error('The inspection inventory exceeds the control frame limit and was not sent');
          continue;
        }
        this.inventoryRevision += 1;
        target.lastInventoryKey = snapshot.key;
        target.ws.send(encoded, (error) => {
          if (error) target.ws.terminate();
        });
      } catch (error) {
        this.logger.warn(`Inspection inventory failed: ${errorMessage(error)}`);
        if (!this.inventoryRetrySpent) {
          this.inventoryRetrySpent = true;
          this.scheduleInventoryRetry();
        }
      }
    }
  }

  private scheduleInventoryRetry(): void {
    if (this.inventoryRetryTimer || this.destroyed) return;
    this.inventoryRetryTimer = setTimeout(() => {
      this.inventoryRetryTimer = null;
      void this.requestInventory();
    }, INSPECTOR_INVENTORY_RETRY_MS);
    this.inventoryRetryTimer.unref();
  }

  private accept(ws: WebSocket): void {
    const connection: Connection = { ws, admitted: false, lastInventoryKey: null, helloTimer: null };
    this.connections.add(connection);
    this.heartbeat.track(ws);
    connection.helloTimer = setTimeout(() => {
      if (!connection.admitted) ws.close(INSPECTOR_CLOSE_PROTOCOL, 'hello expected');
    }, INSPECTOR_HELLO_DEADLINE_MS);
    connection.helloTimer.unref();
    ws.on('error', (error) => this.logger.warn(`Inspector WS error: ${error.message}`));
    ws.on('close', () => this.removeConnection(connection));
    ws.on('message', (raw, isBinary) => this.handleMessage(connection, raw, isBinary));
  }

  private handleMessage(connection: Connection, raw: unknown, isBinary: boolean): void {
    if (isBinary) return this.violation(connection, 'binary frame');
    let frame: z.infer<typeof zFrame>;
    try {
      frame = zFrame.parse(JSON.parse(String(raw)));
    } catch {
      return this.violation(connection, 'malformed frame');
    }
    if (!connection.admitted) {
      if (frame.kind !== 'hello') return this.violation(connection, 'hello expected first');
      return this.handleHello(connection, frame.payload);
    }
    switch (frame.kind) {
      case 'gateway.response':
        return this.handleResponse(connection, frame.payload);
      default:
        return this.violation(connection, `unknown frame kind ${JSON.stringify(frame.kind.slice(0, 32))}`);
    }
  }

  private handleHello(connection: Connection, payload: unknown): void {
    const hello = zInspectionControlHello.safeParse(payload);
    if (!hello.success) return this.violation(connection, 'malformed hello');
    if (hello.data.version !== INSPECTION_CONTROL_VERSION) {
      const message = `inspector control version ${hello.data.version} (inspector ${hello.data.inspectorVersion}) `
        + `does not match Backend version ${INSPECTION_CONTROL_VERSION}`;
      this.logger.warn(message);
      connection.ws.close(INSPECTOR_CLOSE_VERSION, 'control version mismatch');
      return;
    }
    if (connection.helloTimer) clearTimeout(connection.helloTimer);
    connection.helloTimer = null;
    connection.admitted = true;
    // One inspector at a time: the one that just said hello replaces the last.
    const previous = this.active;
    this.active = connection;
    if (previous && previous !== connection) {
      this.failPending(previous, 'The inspector connection was replaced');
      previous.ws.close(INSPECTOR_CLOSE_REPLACED, 'replaced by a newer inspector connection');
    }
    this.logger.log(`Inspector ${hello.data.inspectorVersion} connected (${hello.data.mode})`);
    void this.sendInventory();
  }

  private handleResponse(connection: Connection, payload: unknown): void {
    const parsed = zInspectionGatewayResponse.safeParse(payload);
    if (!parsed.success) return this.violation(connection, 'malformed gateway.response');
    const entry = this.pending.get(parsed.data.id);
    // A late answer to a request that already timed out is not an error.
    if (!entry || entry.connection !== connection) return;
    this.pending.delete(parsed.data.id);
    clearTimeout(entry.timer);
    const size = Buffer.byteLength(JSON.stringify(parsed.data.body ?? null));
    if (size > INSPECTION_GATEWAY_MAX_RESPONSE_BYTES) {
      entry.reject(new ServiceUnavailableException({
        code: 'INSPECTOR_RESPONSE_TOO_LARGE',
        message: 'The inspector response exceeds the gateway limit',
      }));
      return;
    }
    entry.resolve({ status: parsed.data.status, body: parsed.data.body });
  }

  private violation(connection: Connection, reason: string): void {
    this.logger.warn(`Inspector protocol violation: ${reason}`);
    connection.ws.close(INSPECTOR_CLOSE_PROTOCOL, reason.slice(0, 100));
  }

  private removeConnection(connection: Connection): void {
    if (connection.helloTimer) clearTimeout(connection.helloTimer);
    connection.helloTimer = null;
    this.connections.delete(connection);
    this.failPending(connection, 'The inspector disconnected');
    if (this.active === connection) this.active = null;
  }

  /** Fails the pending calls of one connection, or all of them with `null`. */
  private failPending(connection: Connection | null, message: string): void {
    for (const [id, entry] of this.pending) {
      if (connection !== null && entry.connection !== connection) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(unavailable(message));
    }
  }

  private pendingConnectionCount(): number {
    let count = 0;
    for (const connection of this.connections) if (!connection.admitted) count += 1;
    return count;
  }
}

function refuse(socket: Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
