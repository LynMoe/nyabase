import {
  INSPECTION_CONTROL_MAX_FRAME_BYTES, INSPECTION_CONTROL_VERSION, INSPECTION_GATEWAY_MAX_RESPONSE_BYTES,
  zInspectionGatewayRequest, zInspectionInventory,
  type InspectionControlHello, type InspectionGatewayRequest, type InspectionGatewayResponse, type InspectionInventory,
} from '@nyabase/common';
import WebSocket from 'ws';
import { z } from 'zod';
import { errorText, type Log } from './log.js';

/*
 * The control link to the Backend (common/src/protocol/inspection-control.ts): the inspector is the
 * client of `wss://<backend>/ws/inspector`. It sends `hello`, receives the whole inventory (after
 * hello and after every change), answers `gateway.request` frames through the admin router and
 * `gateway.response`s, and keeps the connection alive with ping/pong. The Backend being down for
 * hours is normal: reconnect with backoff 1 s -> 60 s, forever; the inspector keeps working
 * (sensors, processing) without it. The backoff only resets after a connection proved useful (an
 * inventory arrived, or it lived `stableMs`): a Backend that accepts and then closes (4426 version
 * mismatch, 4409 replaced) is retried at the maximum delay, not every second.
 * Inventory frames are handled one at a time in arrival order (the revision counter restarts with
 * the Backend process, so order of arrival is the only truth).
 */

const zFrame = z.object({ ts: z.union([z.number(), z.string()]).optional(), kind: z.string(), payload: z.unknown() });

export interface ControlLinkOptions {
  url: string;
  token: string;
  inspectorVersion: string;
  log: Log;
  onInventory: (inventory: InspectionInventory) => Promise<void> | void;
  onGateway: (request: InspectionGatewayRequest) => Promise<InspectionGatewayResponse>;
  heartbeatMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  /** A connection that lived this long counts as healthy for the backoff (default 60 s). */
  stableMs?: number;
  /** Test seam: extra WebSocket options (a CA, ...). */
  socketOptions?: WebSocket.ClientOptions;
}

interface SessionOutcome {
  opened: boolean;
  code: number;
  reason: string;
  /** An inventory arrived, or the connection lived long enough: the next failure starts from the minimum delay. */
  healthy: boolean;
}

export class ControlLink {
  private socket: WebSocket | null = null;
  private stopped = false;
  private wake: (() => void) | null = null;
  private loopPromise: Promise<void> | null = null;
  private connectedFlag = false;
  private inventoryChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: ControlLinkOptions) {}

  get connected(): boolean {
    return this.connectedFlag;
  }

  start(): void {
    this.stopped = false;
    this.loopPromise ??= this.loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.socket?.close(1001, 'inspector stopping');
    this.wake?.();
    await this.loopPromise;
    this.loopPromise = null;
    await this.inventoryChain;
  }

  private async loop(): Promise<void> {
    const min = this.options.backoffMinMs ?? 1000;
    const max = this.options.backoffMaxMs ?? 60_000;
    let delay = min;
    while (!this.stopped) {
      const outcome = await this.session().catch((error: unknown) => {
        this.options.log(`control link: ${errorText(error)}`);
        return { opened: false, code: 0, reason: '', healthy: false };
      });
      this.connectedFlag = false;
      if (this.stopped) break;
      if (outcome.healthy) delay = min;
      if (outcome.code === 4426) this.options.log(`Backend refused control protocol ${INSPECTION_CONTROL_VERSION}: ${outcome.reason || 'no reason given'}`);
      // The Backend answered and said no (wrong protocol, or another inspector replaced this one): trying again soon cannot change that.
      if (outcome.code === 4426 || outcome.code === 4409) delay = max;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay / 2 + Math.random() * (delay / 2));
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = null;
      delay = Math.min(delay * 2, max);
    }
  }

  private send(socket: WebSocket, kind: string, payload: unknown): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ ts: Date.now(), kind, payload }));
  }

  private session(): Promise<SessionOutcome> {
    const { options } = this;
    return new Promise((resolve) => {
      const socket = new WebSocket(options.url, {
        headers: { authorization: `Bearer ${options.token}` },
        maxPayload: INSPECTION_CONTROL_MAX_FRAME_BYTES,
        perMessageDeflate: false,
        handshakeTimeout: 15_000,
        ...options.socketOptions,
      });
      this.socket = socket;
      let opened = false;
      let openedAt = 0;
      const session = { inventories: 0 };
      let alive = true;
      let heartbeat: NodeJS.Timeout | null = null;
      socket.on('open', () => {
        opened = true;
        openedAt = Date.now();
        this.connectedFlag = true;
        const hello: InspectionControlHello = { version: INSPECTION_CONTROL_VERSION, inspectorVersion: options.inspectorVersion, mode: 'shadow' };
        this.send(socket, 'hello', hello);
        options.log('control link connected');
        heartbeat = setInterval(() => {
          if (!alive) {
            socket.terminate();
            return;
          }
          alive = false;
          socket.ping();
        }, options.heartbeatMs ?? 20_000);
      });
      socket.on('pong', () => {
        alive = true;
      });
      socket.on('ping', () => {
        alive = true;
      });
      socket.on('message', (data, isBinary) => {
        alive = true;
        if (isBinary) {
          socket.close(1003, 'binary frame');
          return;
        }
        void this.onFrame(socket, data.toString(), session).catch((error: unknown) => options.log(`control frame failed: ${errorText(error)}`));
      });
      socket.on('error', (error) => options.log(`control link socket: ${errorText(error)}`));
      // No 'unexpected-response' listener: with one, ws leaves the handshake open after a refused upgrade
      // (503 during Backend shutdown, 401), 'close' never fires and the link would never reconnect.
      // Without it ws aborts, emits 'error' ("Unexpected server response: 503", logged above) and 'close'.
      socket.on('close', (code, reason) => {
        if (heartbeat) clearInterval(heartbeat);
        if (this.socket === socket) this.socket = null;
        resolve({ opened, code, reason: reason.toString(), healthy: session.inventories > 0 || (opened && Date.now() - openedAt >= (options.stableMs ?? 60_000)) });
      });
    });
  }

  private async onFrame(socket: WebSocket, text: string, session: { inventories: number }): Promise<void> {
    let frame: z.infer<typeof zFrame>;
    try {
      frame = zFrame.parse(JSON.parse(text));
    } catch {
      this.options.log('control link: malformed frame ignored');
      return;
    }
    if (frame.kind === 'inventory') {
      const inventory = zInspectionInventory.safeParse(frame.payload);
      if (!inventory.success) {
        this.options.log(`control link: invalid inventory ignored (${inventory.error.issues[0]?.message ?? 'invalid'})`);
        return;
      }
      session.inventories += 1;
      await this.enqueueInventory(inventory.data);
    } else if (frame.kind === 'gateway.request') {
      const request = zInspectionGatewayRequest.safeParse(frame.payload);
      if (!request.success) {
        this.options.log('control link: invalid gateway request ignored');
        return;
      }
      this.send(socket, 'gateway.response', await this.answer(request.data));
    }
    // Unknown kinds (a newer Backend) are ignored.
  }

  private enqueueInventory(inventory: InspectionInventory): Promise<void> {
    const next = this.inventoryChain.then(() => this.options.onInventory(inventory));
    this.inventoryChain = next.catch(() => undefined);
    return next;
  }

  private async answer(request: InspectionGatewayRequest): Promise<InspectionGatewayResponse> {
    let response: InspectionGatewayResponse;
    try {
      response = await this.options.onGateway(request);
    } catch (error) {
      this.options.log(`gateway ${request.method} ${request.path} failed: ${errorText(error)}`);
      response = { id: request.id, status: 500, body: { code: 'INTERNAL', message: 'internal error' } };
    }
    if (Buffer.byteLength(JSON.stringify(response.body)) > INSPECTION_GATEWAY_MAX_RESPONSE_BYTES) {
      return { id: request.id, status: 500, body: { code: 'RESPONSE_TOO_LARGE', message: 'the response exceeds the gateway limit; narrow the query' } };
    }
    return response;
  }
}
