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
 * (sensors, processing) without it.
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
  /** Test seam: extra WebSocket options (a CA, ...). */
  socketOptions?: WebSocket.ClientOptions;
}

export class ControlLink {
  private socket: WebSocket | null = null;
  private stopped = false;
  private wake: (() => void) | null = null;
  private loopPromise: Promise<void> | null = null;
  private connectedFlag = false;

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
  }

  private async loop(): Promise<void> {
    const min = this.options.backoffMinMs ?? 1000;
    const max = this.options.backoffMaxMs ?? 60_000;
    let delay = min;
    while (!this.stopped) {
      const outcome = await this.session().catch((error: unknown) => {
        this.options.log(`control link: ${errorText(error)}`);
        return { opened: false, code: 0, reason: '' };
      });
      this.connectedFlag = false;
      if (this.stopped) break;
      if (outcome.opened) delay = min;
      if (outcome.code === 4426) this.options.log(`Backend refused control protocol ${INSPECTION_CONTROL_VERSION}: ${outcome.reason || 'no reason given'}`);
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

  private session(): Promise<{ opened: boolean; code: number; reason: string }> {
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
      let alive = true;
      let heartbeat: NodeJS.Timeout | null = null;
      socket.on('open', () => {
        opened = true;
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
        void this.onFrame(socket, data.toString()).catch((error: unknown) => options.log(`control frame failed: ${errorText(error)}`));
      });
      socket.on('error', (error) => options.log(`control link socket: ${errorText(error)}`));
      socket.on('unexpected-response', (_req, res) => options.log(`control link refused: HTTP ${res.statusCode}`));
      socket.on('close', (code, reason) => {
        if (heartbeat) clearInterval(heartbeat);
        if (this.socket === socket) this.socket = null;
        resolve({ opened, code, reason: reason.toString() });
      });
    });
  }

  private async onFrame(socket: WebSocket, text: string): Promise<void> {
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
      await this.options.onInventory(inventory.data);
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
