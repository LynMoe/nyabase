import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { INSPECTION_CONTROL_VERSION, Role, type InspectionGatewayRequest, type InspectionGatewayResponse, type InspectionInventory } from '@nyabase/common';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlLink } from './control-link.js';
import { fixtureInventory, gatewayRequest, caller } from './service.test-helper.js';
import { silentLog } from './log.js';

interface Mock {
  server: WebSocketServer;
  url: string;
  sockets: WebSocket[];
  headers: string[];
  frames: { kind: string; payload: unknown }[];
}

async function mockBackend(): Promise<Mock> {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const mock: Mock = { server, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/inspector`, sockets: [], headers: [], frames: [] };
  server.on('connection', (socket, request) => {
    mock.sockets.push(socket);
    mock.headers.push(String(request.headers.authorization));
    socket.on('message', (data) => mock.frames.push(JSON.parse(data.toString()) as { kind: string; payload: unknown }));
  });
  return mock;
}

async function until(condition: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

let mock: Mock | null = null;
let link: ControlLink | null = null;
afterEach(async () => {
  await link?.stop();
  for (const s of mock?.sockets ?? []) s.terminate();
  await new Promise<void>((resolve) => (mock ? mock.server.close(() => resolve()) : resolve()));
  mock = null;
  link = null;
});

function makeLink(url: string, inventories: InspectionInventory[], extra: { gateway?: (request: InspectionGatewayRequest) => Promise<InspectionGatewayResponse> } = {}): ControlLink {
  return new ControlLink({
    url, token: 'secret-token', inspectorVersion: 'test', log: silentLog, backoffMinMs: 20, backoffMaxMs: 80, heartbeatMs: 100,
    onInventory: (inventory) => {
      inventories.push(inventory);
    },
    onGateway: extra.gateway ?? (async (request) => ({ id: request.id, status: 200, body: { echoed: request.path } })),
  });
}

describe('control link', () => {
  it('authenticates, says hello, applies inventories and answers gateway requests', async () => {
    mock = await mockBackend();
    const inventories: InspectionInventory[] = [];
    link = makeLink(mock.url, inventories);
    link.start();
    await until(() => mock?.frames.length === 1);
    expect(mock.headers[0]).toBe('Bearer secret-token');
    expect(mock.frames[0]).toMatchObject({ kind: 'hello', payload: { version: INSPECTION_CONTROL_VERSION, mode: 'shadow' } });

    const socket = mock.sockets[0] as WebSocket;
    socket.send(JSON.stringify({ ts: Date.now(), kind: 'inventory', payload: fixtureInventory(3) }));
    socket.send(JSON.stringify({ ts: Date.now(), kind: 'inventory', payload: { bogus: true } }));
    socket.send(JSON.stringify({ ts: Date.now(), kind: 'future.kind', payload: {} }));
    await until(() => inventories.length === 1);
    expect(inventories[0]?.revision).toBe(3);

    const request = gatewayRequest('GET', '/overview', caller(Role.Admin));
    socket.send(JSON.stringify({ ts: Date.now(), kind: 'gateway.request', payload: request }));
    await until(() => mock?.frames.some((f) => f.kind === 'gateway.response') === true);
    expect(mock.frames.find((f) => f.kind === 'gateway.response')?.payload).toEqual({ id: request.id, status: 200, body: { echoed: '/overview' } });
    expect(link.connected).toBe(true);
  });

  it('turns a failing handler into a 500 and an oversized answer into an error', async () => {
    mock = await mockBackend();
    let mode: 'throw' | 'big' = 'throw';
    link = makeLink(mock.url, [], {
      gateway: async (request) => {
        if (mode === 'throw') throw new Error('boom');
        return { id: request.id, status: 200, body: 'x'.repeat(5 * 1024 * 1024) };
      },
    });
    link.start();
    await until(() => mock?.sockets.length === 1);
    const socket = mock.sockets[0] as WebSocket;
    const send = (id: string): void => socket.send(JSON.stringify({ ts: 1, kind: 'gateway.request', payload: { ...gatewayRequest('GET', '/x', caller(Role.Admin)), id } }));
    const first = randomUUID();
    send(first);
    await until(() => mock?.frames.some((f) => (f.payload as { id?: string }).id === first) === true);
    expect(mock.frames.find((f) => (f.payload as { id?: string }).id === first)?.payload).toMatchObject({ status: 500, body: { code: 'INTERNAL' } });
    mode = 'big';
    const second = randomUUID();
    send(second);
    await until(() => mock?.frames.some((f) => (f.payload as { id?: string }).id === second) === true);
    expect(mock.frames.find((f) => (f.payload as { id?: string }).id === second)?.payload).toMatchObject({ status: 500, body: { code: 'RESPONSE_TOO_LARGE' } });
  });

  it('reconnects with backoff after the Backend goes away, also when it is down at the start', async () => {
    mock = await mockBackend();
    const url = mock.url;
    const port = Number(new URL(url.replace('ws:', 'http:')).port);
    // Backend down first: the link keeps trying.
    await new Promise<void>((resolve) => mock?.server.close(() => resolve()));
    mock = null;
    const inventories: InspectionInventory[] = [];
    link = makeLink(url, inventories);
    link.start();
    await new Promise((r) => setTimeout(r, 150));
    expect(link.connected).toBe(false);

    const server = new WebSocketServer({ port, host: '127.0.0.1' });
    const sockets: WebSocket[] = [];
    server.on('connection', (socket) => {
      sockets.push(socket);
      socket.send(JSON.stringify({ ts: 1, kind: 'inventory', payload: fixtureInventory(1) }));
    });
    await until(() => inventories.length === 1);
    // Drop the connection: it comes back and receives the inventory again.
    sockets[0]?.terminate();
    await until(() => inventories.length === 2);
    expect(sockets).toHaveLength(2);
    await link.stop();
    for (const s of sockets) s.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('closes a half-open connection when pongs stop', async () => {
    mock = await mockBackend();
    mock.server.on('connection', (socket) => {
      // A peer that never answers pings (the library answers automatically; a paused socket cannot).
      socket.pause();
      (socket as unknown as { _socket: { pause(): void } })._socket.pause();
    });
    link = makeLink(mock.url, []);
    link.start();
    await until(() => (mock?.sockets.length ?? 0) >= 2, 5000);
  });

  it('reconnects after the Backend refuses the upgrade (503 during its shutdown, 401)', async () => {
    let requests = 0;
    const http = createServer((_req, res) => {
      requests += 1;
      res.statusCode = 503;
      res.end('shutting down');
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    try {
      link = makeLink(`ws://127.0.0.1:${(http.address() as AddressInfo).port}/ws/inspector`, []);
      link.start();
      await until(() => requests >= 3);
      await link.stop();
    } finally {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  });

  it('backs off to the maximum when the Backend accepts and immediately closes with 4426 / 4409', async () => {
    mock = await mockBackend();
    mock.server.on('connection', (socket) => socket.close(4409, 'replaced'));
    link = new ControlLink({
      url: mock.url, token: 't', inspectorVersion: 'test', log: silentLog, backoffMinMs: 10, backoffMaxMs: 400, heartbeatMs: 100,
      onInventory: () => undefined, onGateway: async (request) => ({ id: request.id, status: 200, body: null }),
    });
    link.start();
    await new Promise((r) => setTimeout(r, 600));
    // Delay goes straight to 400 ms (jittered 200-400): a handful of connections, not dozens.
    expect(mock.sockets.length).toBeGreaterThanOrEqual(1);
    expect(mock.sockets.length).toBeLessThanOrEqual(4);
  });

  it('keeps the backoff low after a connection that delivered an inventory', async () => {
    mock = await mockBackend();
    mock.server.on('connection', (socket) => {
      socket.send(JSON.stringify({ ts: 1, kind: 'inventory', payload: fixtureInventory(1) }));
      setTimeout(() => socket.close(1001, 'restart'), 20);
    });
    link = new ControlLink({
      url: mock.url, token: 't', inspectorVersion: 'test', log: silentLog, backoffMinMs: 10, backoffMaxMs: 400, heartbeatMs: 100,
      onInventory: () => undefined, onGateway: async (request) => ({ id: request.id, status: 200, body: null }),
    });
    link.start();
    await until(() => (mock?.sockets.length ?? 0) >= 6);
  });

  it('applies inventory frames one at a time, in arrival order', async () => {
    mock = await mockBackend();
    const done: number[] = [];
    let running = 0;
    let overlap = false;
    link = new ControlLink({
      url: mock.url, token: 't', inspectorVersion: 'test', log: silentLog, backoffMinMs: 20, backoffMaxMs: 80, heartbeatMs: 100,
      onInventory: async (inventory) => {
        running += 1;
        if (running > 1) overlap = true;
        // The first (older) inventory is the slow one: concurrent handling would let it finish last.
        await new Promise((r) => setTimeout(r, inventory.revision === 1 ? 80 : 5));
        done.push(inventory.revision);
        running -= 1;
      },
      onGateway: async (request) => ({ id: request.id, status: 200, body: null }),
    });
    link.start();
    await until(() => mock?.sockets.length === 1);
    const socket = mock.sockets[0] as WebSocket;
    for (const revision of [1, 2, 3]) socket.send(JSON.stringify({ ts: 1, kind: 'inventory', payload: fixtureInventory(revision) }));
    await until(() => done.length === 3);
    expect(done).toEqual([1, 2, 3]);
    expect(overlap).toBe(false);
  });
});
