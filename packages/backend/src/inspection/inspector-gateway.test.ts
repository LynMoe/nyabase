import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { WebSocket } from 'ws';
import {
  INSPECTION_CONTROL_MAX_FRAME_BYTES,
  INSPECTION_CONTROL_PATH,
  INSPECTION_CONTROL_VERSION,
  INSPECTION_GATEWAY_MAX_RESPONSE_BYTES,
  type InspectionInventory,
} from '@nyabase/common';
import { INSPECTOR_INVENTORY_RETRY_MS, InspectorGateway } from './inspector-gateway.js';
import type { InspectionInventorySnapshot } from './inspection-inventory.service.js';

const TOKEN = 'inspector-token-'.padEnd(40, 'x');
const HELLO = { version: INSPECTION_CONTROL_VERSION, inspectorVersion: '0.0.0+test', mode: 'shadow' };

function snapshot(key: string): InspectionInventorySnapshot {
  return {
    key,
    stamp: (revision) => ({
      generatedAt: new Date().toISOString(),
      revision,
      servers: [],
      users: [],
      workloads: [],
    } satisfies InspectionInventory),
  };
}

interface Harness {
  gateway: InspectorGateway;
  server: http.Server;
  url: string;
  read: Mock<() => Promise<InspectionInventorySnapshot>>;
  listeners: Map<string, (reason: string) => Promise<void>>;
}

let harness: Harness;
const config = (token: string) => ({ get: (key: string) => (key === 'inspector.token' ? token : undefined) }) as never;
const sockets: WebSocket[] = [];

async function start(): Promise<Harness> {
  const read = vi.fn<() => Promise<InspectionInventorySnapshot>>(() => Promise.resolve(snapshot('a')));
  const listeners = new Map<string, (reason: string) => Promise<void>>();
  const gateway = new InspectorGateway(
    { read } as never,
    { register: (channel: string, listener: (reason: string) => Promise<void>) => {
      listeners.set(channel, listener);
      return () => listeners.delete(channel);
    } } as never,
    config(TOKEN),
  );
  gateway.onModuleInit();
  const server = http.createServer();
  gateway.attachToHttpServer(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { gateway, server, url: `ws://127.0.0.1:${port}${INSPECTION_CONTROL_PATH}`, read, listeners };
}

interface Client {
  ws: WebSocket;
  frames: Array<{ kind: string; payload: unknown }>;
  closed: Promise<number>;
  next(kind: string): Promise<Record<string, unknown>>;
}

function connect(token: string | null = TOKEN): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(harness.url, token === null ? {} : { headers: { authorization: `Bearer ${token}` } });
    sockets.push(ws);
    const frames: Client['frames'] = [];
    const waiters: Array<() => void> = [];
    const closed = new Promise<number>((done) => ws.on('close', (code) => done(code)));
    ws.on('message', (raw) => {
      frames.push(JSON.parse(raw.toString()));
      waiters.splice(0).forEach((wake) => wake());
    });
    const client: Client = {
      ws,
      frames,
      closed,
      async next(kind) {
        for (;;) {
          const index = frames.findIndex((frame) => frame.kind === kind);
          if (index >= 0) return frames.splice(index, 1)[0]!.payload as Record<string, unknown>;
          await new Promise<void>((wake) => waiters.push(wake));
        }
      },
    };
    ws.on('open', () => resolve(client));
    ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.on('error', reject);
  });
}

function send(client: Client, kind: string, payload: unknown): void {
  client.ws.send(JSON.stringify({ ts: Date.now(), kind, payload }));
}

async function admitted(): Promise<Client> {
  const client = await connect();
  send(client, 'hello', HELLO);
  await client.next('inventory');
  return client;
}

beforeEach(async () => {
  harness = await start();
});

afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await harness.gateway.onModuleDestroy();
  await new Promise<void>((resolve) => harness.server.close(() => resolve()));
});

describe('InspectorGateway link', () => {
  it('refuses a missing or wrong token with 401', async () => {
    await expect(connect(null)).rejects.toThrow('HTTP 401');
    await expect(connect('wrong-token-'.padEnd(40, 'y'))).rejects.toThrow('HTTP 401');
  });

  it('is inert without a token: 503 on upgrade and on the gateway', async () => {
    const gateway = new InspectorGateway({ read: vi.fn() } as never, { register: () => () => undefined } as never, config(''));
    const server = http.createServer();
    gateway.attachToHttpServer(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const saved = harness.url;
    harness.url = `ws://127.0.0.1:${port}${INSPECTION_CONTROL_PATH}`;
    try {
      expect(gateway.enabled).toBe(false);
      await expect(connect()).rejects.toThrow('HTTP 503');
      await expect(gateway.request(call('GET', '/overview')))
        .rejects.toMatchObject({ response: { code: 'INSPECTOR_UNAVAILABLE' } });
    } finally {
      harness.url = saved;
      await gateway.onModuleDestroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('sends the inventory after hello with revision 1', async () => {
    const client = await connect();
    send(client, 'hello', HELLO);
    const inventory = await client.next('inventory');
    expect(inventory).toMatchObject({ revision: 1, workloads: [] });
    expect(harness.gateway.connected).toBe(true);
  });

  it('closes a hello with another version with 4426', async () => {
    const client = await connect();
    send(client, 'hello', { ...HELLO, version: INSPECTION_CONTROL_VERSION + 1 });
    expect(await client.closed).toBe(4426);
    expect(harness.gateway.connected).toBe(false);
  });

  it('closes a frame before hello, an unknown kind and a malformed frame with 4400', async () => {
    const early = await connect();
    send(early, 'gateway.response', {});
    expect(await early.closed).toBe(4400);

    const unknown = await admitted();
    send(unknown, 'hold.request', {});
    expect(await unknown.closed).toBe(4400);

    const malformed = await connect();
    malformed.ws.send('not json');
    expect(await malformed.closed).toBe(4400);
  });

  it('closes an oversize frame (1009)', async () => {
    const client = await admitted();
    client.ws.send(JSON.stringify({
      ts: 1, kind: 'gateway.response', payload: { pad: 'x'.repeat(INSPECTION_CONTROL_MAX_FRAME_BYTES) },
    }));
    expect(await client.closed).toBe(1009);
  });

  it('replaces the older inspector with 4409 and fails its pending calls', async () => {
    const first = await admitted();
    const pending = harness.gateway.request(call('GET', '/overview'));
    const assertion = expect(pending).rejects.toMatchObject({ response: { code: 'INSPECTOR_UNAVAILABLE' } });
    await first.next('gateway.request');
    const second = await connect();
    send(second, 'hello', HELLO);
    await second.next('inventory');
    expect(await first.closed).toBe(4409);
    await assertion;
    expect(harness.gateway.connected).toBe(true);
  });
});

function call(method: 'GET' | 'POST', path: string, body: unknown = null) {
  return {
    method,
    path,
    query: {},
    body,
    caller: { userId: randomUUID(), username: 'admin', role: 'admin' as never, impersonatorId: null },
  };
}

describe('InspectorGateway requests', () => {
  it('round-trips a call and relays status and body', async () => {
    const client = await admitted();
    const result = harness.gateway.request(call('POST', '/binaries/abc/investigate', { a: 1 }));
    const request = await client.next('gateway.request');
    expect(request).toMatchObject({ method: 'POST', path: '/binaries/abc/investigate', body: { a: 1 } });
    send(client, 'gateway.response', { id: request.id, status: 202, body: { queued: true } });
    await expect(result).resolves.toEqual({ status: 202, body: { queued: true } });
  });

  it('answers 503 without an inspector', async () => {
    await expect(harness.gateway.request(call('GET', '/overview')))
      .rejects.toMatchObject({ response: { code: 'INSPECTOR_UNAVAILABLE' }, status: 503 });
  });

  it('answers 504 after the timeout and ignores the late response', async () => {
    const client = await admitted();
    const result = harness.gateway.request(call('GET', '/overview'), 30);
    const request = await client.next('gateway.request');
    await expect(result).rejects.toMatchObject({ response: { code: 'INSPECTOR_TIMEOUT' }, status: 504 });
    send(client, 'gateway.response', { id: request.id, status: 200, body: null });
    // Still connected: a late answer is not a protocol violation.
    const again = harness.gateway.request(call('GET', '/overview'));
    const second = await client.next('gateway.request');
    send(client, 'gateway.response', { id: second.id, status: 200, body: { ok: true } });
    await expect(again).resolves.toMatchObject({ status: 200 });
  });

  it('fails pending calls with 503 when the inspector disconnects', async () => {
    const client = await admitted();
    const result = harness.gateway.request(call('GET', '/overview'));
    await client.next('gateway.request');
    client.ws.terminate();
    await expect(result).rejects.toMatchObject({ response: { code: 'INSPECTOR_UNAVAILABLE' } });
  });

  it('rejects a response over the size cap', async () => {
    const client = await admitted();
    const result = harness.gateway.request(call('GET', '/overview'));
    const request = await client.next('gateway.request');
    const body = 'x'.repeat(INSPECTION_GATEWAY_MAX_RESPONSE_BYTES + 1);
    send(client, 'gateway.response', { id: request.id, status: 200, body });
    await expect(result).rejects.toMatchObject({ response: { code: 'INSPECTOR_RESPONSE_TOO_LARGE' } });
  });
});

describe('InspectorGateway inventory', () => {
  it('coalesces changes: one read at a time and one more for everything that arrived meanwhile', async () => {
    const client = await admitted();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let n = 0;
    harness.read.mockImplementation(() => {
      n += 1;
      const key = `k${n}`;
      return n === 1 ? gate.then(() => snapshot(key)) : Promise.resolve(snapshot(key));
    });
    const notify = harness.listeners.get('inspection')!;
    const first = notify('a');
    const rest = [notify('b'), notify('c'), notify('d')];
    expect(harness.read).toHaveBeenCalledTimes(2); // hello's read + the first notify's
    release();
    await Promise.all([first, ...rest]);
    // The first read, then one more for b, c and d together.
    expect(harness.read).toHaveBeenCalledTimes(3);
    const received = [await client.next('inventory'), await client.next('inventory')];
    expect(received.map((inventory) => inventory.revision)).toEqual([2, 3]);
  });

  it('does not resend unchanged content on a connection', async () => {
    const client = await admitted();
    await harness.listeners.get('inspection')!('same');
    await harness.listeners.get('inspection')!('same');
    expect(harness.read).toHaveBeenCalledTimes(3);
    expect(client.frames.filter((frame) => frame.kind === 'inventory')).toHaveLength(0);
  });

  it('retries a failed read once, and a new signal earns one more retry', async () => {
    const client = await admitted();
    vi.useFakeTimers();
    try {
      harness.read.mockRejectedValue(new Error('db down'));
      await harness.listeners.get('inspection')!('x');
      expect(harness.read).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(INSPECTOR_INVENTORY_RETRY_MS);
      expect(harness.read).toHaveBeenCalledTimes(3); // the one retry
      await vi.advanceTimersByTimeAsync(INSPECTOR_INVENTORY_RETRY_MS * 4);
      expect(harness.read).toHaveBeenCalledTimes(3); // and no more
      harness.read.mockResolvedValue(snapshot('fresh'));
      await harness.listeners.get('inspection')!('y');
      expect(harness.read).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
    expect((await client.next('inventory')).revision).toBe(2);
  });

  it('sends the full inventory again to a new connection', async () => {
    await admitted();
    const second = await connect();
    send(second, 'hello', HELLO);
    expect((await second.next('inventory')).revision).toBe(2);
  });
});
