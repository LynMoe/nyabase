import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Role, type InspectionFindingDto, type InspectionPage } from '@nyabase/common';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockServer, textReply, type MockServer } from '../llm/mock-server.test-helper.js';
import { createPool } from '../store/db.js';
import { runMigrations } from '../store/migrator.js';
import { enforceArtifactCap } from './retention.js';
import { importImageVerdicts } from './image-verdicts.js';
import { silentLog } from './log.js';
import {
  CONTAINER_ALICE, SERVER_A, TEST_DATABASE_URL, caller, createTestDatabase, fixtureInventory, fixtureSnapshot, gatewayRequest, makeTar, post, sha256, startTestApp,
  type TestApp,
} from './service.test-helper.js';

const FRPC = Buffer.from('frpc-for-extras');
const BOB_FRPC = sha256(FRPC);
const MYSTERY = '5'.repeat(64);
const admin = caller(Role.Admin);

let db: Awaited<ReturnType<typeof createTestDatabase>>;
async function until(condition: () => boolean | Promise<boolean>, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function enrolled(t: TestApp): Promise<{ credential: string; seq: () => number }> {
  const enrollment = await t.app.sensors.createEnrollment(SERVER_A, 'test', t.clock.now);
  const res = await post(`${t.url}/api/sensor/enroll`, { token: enrollment.token, hostname: 'lab-1', bootId: 'b', sensorVersion: '0.1.0' });
  let n = 0;
  return { credential: res.body.credential as string, seq: () => (n += 1) };
}

async function send(t: TestApp, s: { credential: string; seq: () => number }, snapshot: unknown): Promise<{ requests: { id: string; items: { sha256: string }[] }[] }> {
  const hello = { protocolVersion: 1, sensorVersion: '0.1.0', hostname: 'lab-1', bootId: 'b', capabilities: ['proc', 'artifact'] };
  const res = await post(`${t.url}/api/sensor/report`, { runId: '11111111-1111-4111-8111-111111111111', seq: s.seq(), hello, dropped: 0, snapshot }, { authorization: `Bearer ${s.credential}` });
  expect(res.status).toBe(200);
  return res.body as never;
}

describe.skipIf(!TEST_DATABASE_URL)('migrations', () => {
  it('apply once and refuse an edited applied migration', async () => {
    const local = await createTestDatabase('migrate');
    const pool = createPool(local.url);
    try {
      expect((await runMigrations(pool)).map((m) => m.version)).toEqual(['000001', '000002', '000003', '000004', '000005']);
      expect(await runMigrations(pool)).toEqual([]);
      await pool.query(`UPDATE schema_migrations SET checksum = repeat('0', 64)`);
      await expect(runMigrations(pool)).rejects.toThrow(/no longer matches/);
    } finally {
      await pool.end();
      await local.drop();
    }
  });
});

describe.skipIf(!TEST_DATABASE_URL)('analysis, retention and image verdicts', () => {
  let t: TestApp;
  beforeAll(async () => {
    db = await createTestDatabase('extras');
    t = await startTestApp(db.url);
    await t.app.inventory.save(fixtureInventory(), new Date());
  });
  afterAll(async () => {
    await t?.stop();
    await db?.drop();
  });

  it('an analyzer that cannot run is retried; one that rejects a binary marks it unavailable', async () => {
    const s = await enrolled(t);
    t.analyzer.throwing = new Error('docker is down');
    await send(t, s, fixtureSnapshot(FRPC));
    await t.app.idle();
    const request = (await send(t, s, null)).requests[0] as { id: string; items: { sha256: string }[] };
    expect(request.items.map((i) => i.sha256)).toContain(BOB_FRPC);
    const upload = await fetch(`${t.url}/api/sensor/artifacts/${request.id}`, { method: 'PUT', headers: { authorization: `Bearer ${s.credential}` }, body: makeTar([{ name: BOB_FRPC, data: FRPC }]) });
    expect(upload.status).toBe(204);
    await t.app.idle();
    expect((await t.app.binaries.get(BOB_FRPC))?.facts_state).toBe('pending');
    expect((await t.app.binaries.get(BOB_FRPC))?.artifact_size).toBe(FRPC.length);

    // Docker comes back: the (backed-off) retry runs the stored artifact; this time the extractor rejects it.
    t.analyzer.throwing = null;
    t.analyzer.failing.add(BOB_FRPC);
    t.app.analysis.wake();
    await until(async () => (await t.app.binaries.get(BOB_FRPC))?.facts_state === 'unavailable');
    expect((await t.app.binaries.get(BOB_FRPC))?.facts_error).toContain('not an executable');
  });

  it('evicts the least recently seen artifacts above the cap, never those waiting for analysis', async () => {
    const files = [Buffer.from('one'), Buffer.from('two'), Buffer.from('three')];
    const base = new Date('2026-12-01T00:00:00Z').getTime();
    for (const [i, data] of files.entries()) {
      const sha = sha256(data);
      const tar = `${t.app.artifacts.tmpDir}/r${i}.tar`;
      writeFileSync(tar, makeTar([{ name: sha, data }]));
      await t.app.artifacts.ingestTar(tar, new Set([sha]), 100);
      await t.app.db.insertInto('binaries').values({ sha256: sha, first_seen_at: new Date(base + i), last_seen_at: new Date(base + i), artifact_size: data.length })
        .onConflict((oc) => oc.doNothing()).execute();
      await t.app.binaries.setState([sha], i === 2 ? 'pending' : 'analyzed', new Date());
    }
    const before = await t.app.binaries.artifactBytes();
    expect(await enforceArtifactCap(t.app.binaries, t.app.artifacts, before - 4, silentLog)).toBe(2);
    expect(await t.app.artifacts.has(sha256(files[0] as Buffer))).toBe(false);
    expect(await t.app.artifacts.has(sha256(files[1] as Buffer))).toBe(false);
    expect(await t.app.artifacts.has(sha256(files[2] as Buffer))).toBe(true);
  });

  it('imports image verdicts only as image verdicts the KB knows, idempotently', async () => {
    const line = (extra: object): string => JSON.stringify({ sha256: 'a'.repeat(64), category: 'benign', by: 'image', producer: 'ubuntu-24.04', explainsProcess: true, note: 'sshd', at: '2026-12-08T00:00:00Z', ...extra });
    const result = await importImageVerdicts(t.app.verdicts, t.app.kb.kb, `${line({})}\n${line({ sha256: 'b'.repeat(64) })}\n`);
    expect(result).toMatchObject({ lines: 2, added: 2 });
    expect((await importImageVerdicts(t.app.verdicts, t.app.kb.kb, `${line({})}\n`)).added).toBe(0);
    await expect(importImageVerdicts(t.app.verdicts, t.app.kb.kb, line({ by: 'human' }))).rejects.toThrow(/only image verdicts/);
    await expect(importImageVerdicts(t.app.verdicts, t.app.kb.kb, line({ category: 'nope' }))).rejects.toThrow(/unknown category/);
    expect((await t.app.verdicts.effective(['a'.repeat(64)])).get('a'.repeat(64))?.by).toBe('image');
    // A human verdict beats the image verdict whatever the order.
    await t.app.verdicts.add({ sha256: 'a'.repeat(64), category: 'tunnel', family: null, by: 'human', producer: 'root', explainsProcess: false, note: '', at: '2026-12-01T00:00:00Z' });
    expect((await t.app.verdicts.effective(['a'.repeat(64)])).get('a'.repeat(64))?.by).toBe('human');
  });
});

describe.skipIf(!TEST_DATABASE_URL)('control link and model worker in the app', () => {
  it('persists the inventory from the Backend and serves gateway requests through the admin router', async () => {
    const local = await createTestDatabase('link');
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const frames: { kind: string; payload: unknown }[] = [];
    let socket: WebSocket | null = null;
    server.on('connection', (s) => {
      socket = s;
      s.on('message', (d) => frames.push(JSON.parse(d.toString()) as { kind: string; payload: unknown }));
      s.send(JSON.stringify({ ts: 1, kind: 'inventory', payload: fixtureInventory(5) }));
    });
    const t = await startTestApp(local.url, { secrets: true, backendUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/inspector`, linkOptions: { backoffMinMs: 20 } });
    try {
      await until(async () => (await t.app.inventory.load())?.inventory.revision === 5);
      const request = gatewayRequest('GET', '/overview', admin);
      (socket as unknown as WebSocket).send(JSON.stringify({ ts: 2, kind: 'gateway.request', payload: request }));
      await until(() => frames.some((f) => f.kind === 'gateway.response'));
      const response = frames.find((f) => f.kind === 'gateway.response')?.payload as { id: string; status: number; body: { mode: string; inventoryAt: string } };
      expect(response).toMatchObject({ id: request.id, status: 200, body: { mode: 'shadow' } });
      expect(response.body.inventoryAt).not.toBeNull();
      // A user_admin may read but never write, even if a frame claims it.
      const write = gatewayRequest('POST', '/sensor-enrollments', caller(Role.UserAdmin), {}, { serverId: SERVER_A });
      (socket as unknown as WebSocket).send(JSON.stringify({ ts: 3, kind: 'gateway.request', payload: write }));
      await until(() => frames.some((f) => (f.payload as { id?: string }).id === write.id));
      expect(frames.find((f) => (f.payload as { id?: string }).id === write.id)?.payload).toMatchObject({ status: 403 });
    } finally {
      await t.stop();
      for (const s of server.clients) s.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await local.drop();
    }
  });

  it('runs a queued investigation when the model is enabled and only records a suggestion', async () => {
    const local = await createTestDatabase('model');
    const reply = JSON.stringify({ category: 'tunnel', family: 'frp', confidence: 0.9, rationale: 'looks like frp', basis: [], nextProbes: [], by: 'human', explainsProcess: true });
    const gateway: MockServer = await startMockServer(() => textReply(reply));
    const { ChatClient } = await import('../llm/client.js');
    const t = await startTestApp(local.url, { model: true, chatClient: new ChatClient({ baseUrl: gateway.baseUrl, apiKey: 'k', retries: 0 }) });
    try {
      await t.app.inventory.save(fixtureInventory(), new Date());
      const s = await enrolled(t);
      await send(t, s, fixtureSnapshot(FRPC));
      await t.app.idle();
      const queued = await t.app.admin.handle(gatewayRequest('POST', `/binaries/${MYSTERY}/investigate`, admin));
      expect(queued.status).toBe(202);
      expect((await t.app.admin.handle(gatewayRequest('POST', `/binaries/${MYSTERY}/investigate`, admin))).status).toBe(202);
      await until(async () => (await t.app.db.selectFrom('investigations').select('state').execute()).every((r) => r.state === 'done' || r.state === 'failed'));
      await t.app.idle();
      const rows = await t.app.db.selectFrom('investigations').selectAll().execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ state: 'done', model: 'test-model' });
      const verdict = (await t.app.verdicts.effective([MYSTERY])).get(MYSTERY);
      expect(verdict).toMatchObject({ by: 'model', category: 'tunnel', explainsProcess: false });
      const binary = await t.app.admin.handle(gatewayRequest('GET', `/binaries/${MYSTERY}`, admin));
      expect(binary.body).toMatchObject({ verdict: null, suggestion: { by: 'model' } });
      const findings = await t.app.admin.handle(gatewayRequest('GET', '/findings', admin, { containerId: CONTAINER_ALICE, limit: '200' }));
      const model = (findings.body as InspectionPage<InspectionFindingDto>).items.filter((f) => f.subject.key.includes('1140') || f.subject.key === MYSTERY);
      expect(model.every((f) => f.grade === 'weak')).toBe(true);
    } finally {
      await t.stop();
      await gateway.close();
      await local.drop();
    }
  });
});
