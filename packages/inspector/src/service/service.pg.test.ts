import { gzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { Role, type InspectionFindingDto, type InspectionPage, type InspectionBinaryDto, type InspectionOverviewDto, type SensorReportResponse } from '@nyabase/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CONTAINER_ALICE, SERVER_A, TEST_DATABASE_URL, caller, createTestDatabase, fixtureInventory, fixtureSnapshot, gatewayRequest, makeTar, post, sha256, startTestApp,
  type TestApp,
} from './service.test-helper.js';

const FRPC = Buffer.from('frpc-binary-content');
const MYSTERY = '5'.repeat(64);
const admin = caller(Role.Admin, 'root');
const userAdmin = caller(Role.UserAdmin, 'ua');

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let t: TestApp;
let credential = '';
let sensorId = '';
let seq = 0;
const runId = randomUUID();

const hello = { protocolVersion: 1, sensorVersion: '0.1.0', hostname: 'lab-1', bootId: 'b', capabilities: ['proc', 'artifact'] };

async function ask<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, who = admin, query: Record<string, string> = {}, body: unknown = null): Promise<{ status: number; body: T }> {
  const response = await t.app.admin.handle(gatewayRequest(method, path, who, query, body));
  return { status: response.status, body: response.body as T };
}

async function report(snapshot: ReturnType<typeof fixtureSnapshot> | null, extra: { seq?: number } = {}): Promise<{ status: number; body: SensorReportResponse & Record<string, unknown> }> {
  seq += 1;
  const res = await post(`${t.url}/api/sensor/report`, { runId, seq: extra.seq ?? seq, hello, dropped: 0, snapshot }, { authorization: `Bearer ${credential}` });
  return res as never;
}

describe.skipIf(!TEST_DATABASE_URL)('inspector service', () => {
  beforeAll(async () => {
    db = await createTestDatabase('service');
    t = await startTestApp(db.url);
    await t.app.inventory.save(fixtureInventory(), new Date());
  });
  afterAll(async () => {
    await t?.stop();
    await db?.drop();
  });

  describe('enrollment', () => {
    it('is a one-time, expiring, admin-only token', async () => {
      const denied = await ask('POST', '/sensor-enrollments', userAdmin, {}, { serverId: SERVER_A });
      expect(denied.status).toBe(403);
      const unknown = await ask('POST', '/sensor-enrollments', admin, {}, { serverId: randomUUID() });
      expect(unknown.status).toBe(404);
      const created = await ask<{ token: string; expiresAt: string; command: string }>('POST', '/sensor-enrollments', admin, {}, { serverId: SERVER_A });
      expect(created.status).toBe(201);
      expect(created.body.command).toBe(`./install.sh --inspector https://inspector.test --token ${created.body.token} --binary ./nyabase-sensor`);

      const enrollBody = { token: created.body.token, hostname: 'lab-1', bootId: 'b', sensorVersion: '0.1.0' };
      const first = await post(`${t.url}/api/sensor/enroll`, enrollBody);
      expect(first.status).toBe(200);
      expect(first.body.attributionKey).toBe(`nyabase:${SERVER_A}`);
      expect(String(first.body.credential)).toMatch(/^nyis\./);
      credential = first.body.credential as string;
      sensorId = first.body.sensorId as string;
      expect((await post(`${t.url}/api/sensor/enroll`, enrollBody)).status).toBe(401);

      const stored = await t.app.db.selectFrom('sensor_enrollments').selectAll().execute();
      expect(JSON.stringify(stored)).not.toContain(created.body.token.split('.')[2]);

      const expiring = await ask<{ token: string }>('POST', '/sensor-enrollments', admin, {}, { serverId: SERVER_A });
      t.clock.now = new Date(t.clock.now.getTime() + 25 * 3600 * 1000);
      expect((await post(`${t.url}/api/sensor/enroll`, { ...enrollBody, token: expiring.body.token })).status).toBe(401);
      t.clock.now = new Date('2026-12-08T01:00:00Z');
      expect((await post(`${t.url}/api/sensor/enroll`, { ...enrollBody, token: 'garbage' })).status).toBe(400);
    });
  });

  describe('report', () => {
    it('authenticates, validates and answers with cadence', async () => {
      expect((await post(`${t.url}/api/sensor/report`, {})).status).toBe(401);
      const wrong = credential.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a'));
      expect((await post(`${t.url}/api/sensor/report`, {}, { authorization: `Bearer ${wrong}` })).status).toBe(401);
      const invalid = await post(`${t.url}/api/sensor/report`, { runId: 'x' }, { authorization: `Bearer ${credential}` });
      expect(invalid.status).toBe(400);
      const heartbeat = await report(null);
      expect(heartbeat.status).toBe(200);
      expect(heartbeat.body).toEqual({ requests: [], nextReportInSeconds: 60 });
    });

    it('decodes gzip, caps the decompressed size while streaming and rejects unknown encodings', async () => {
      seq += 1;
      const body = gzipSync(Buffer.from(JSON.stringify({ runId, seq, hello, dropped: 0, snapshot: null })));
      const ok = await post(`${t.url}/api/sensor/report`, null, { authorization: `Bearer ${credential}`, 'content-encoding': 'gzip' }, body);
      expect(ok.status).toBe(200);
      const small = await startTestApp(db.url, { sensorLimits: { reportMaxBytes: 2000 } });
      try {
        const bomb = gzipSync(Buffer.alloc(200_000, 0x20));
        expect(bomb.length).toBeLessThan(2000);
        const res = await post(`${small.url}/api/sensor/report`, null, { authorization: `Bearer ${credential}`, 'content-encoding': 'gzip' }, bomb);
        expect(res.status).toBe(413);
        const encoded = await post(`${small.url}/api/sensor/report`, null, { authorization: `Bearer ${credential}`, 'content-encoding': 'br' }, Buffer.from('x'));
        expect(encoded.status).toBe(415);
      } finally {
        await small.stop();
      }
    });

    it('is idempotent on (sensor, run, seq)', async () => {
      const before = Number((await t.app.db.selectFrom('report_receipts').select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow()).n);
      const fixed = 9000;
      expect((await report(null, { seq: fixed })).status).toBe(200);
      expect((await report(null, { seq: fixed })).status).toBe(200);
      const after = Number((await t.app.db.selectFrom('report_receipts').select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow()).n);
      expect(after).toBe(before + 1);
    });
  });

  describe('processing, artifacts and verdicts', () => {
    it('creates findings from a snapshot, requests the executables and keeps one raw snapshot', async () => {
      const first = await report(fixtureSnapshot(FRPC));
      expect(first.status).toBe(200);
      await t.app.idle();
      const findings = await ask<InspectionPage<InspectionFindingDto>>('GET', '/findings', admin, { active: 'true', limit: '200' });
      expect(findings.body.items.length).toBeGreaterThanOrEqual(7);
      expect(findings.body.items.every((f) => f.active)).toBe(true);
      const alice = findings.body.items.find((f) => f.workload.workloadId === `nyabase:${CONTAINER_ALICE}`);
      expect(alice?.workload).toMatchObject({ name: 'alice-gpu1', ownerUsername: 'alice', serverName: 'lab-1' });
      const tunnelBefore = findings.body.items.find((f) => f.category === 'tunnel' && f.grade === 'definite' && f.subject.kind === 'process');
      expect(tunnelBefore).toBeUndefined(); // frpc is only a name until its binary facts arrive

      const byOwner = await ask<InspectionPage<InspectionFindingDto>>('GET', '/findings', admin, { q: 'ALI' });
      expect(byOwner.body.items.length).toBeGreaterThan(0);
      expect(byOwner.body.items.every((f) => f.workload.ownerUsername === 'alice')).toBe(true);
      expect((await ask<InspectionPage<InspectionFindingDto>>('GET', '/findings', admin, { containerId: CONTAINER_ALICE })).body.items.every((f) => f.workload.containerId === CONTAINER_ALICE)).toBe(true);
      expect((await ask('GET', '/findings', admin, { grade: 'bogus' })).status).toBe(400);
      expect((await ask('GET', '/findings', admin, { cursor: 'nonsense' })).status).toBe(400);

      expect((await t.app.db.selectFrom('host_snapshots').select('sensor_id').execute())).toHaveLength(1);
      const next = await report(null);
      expect(next.body.requests).toHaveLength(1);
      expect(next.body.nextReportInSeconds).toBe(10);
      const request = next.body.requests[0] as { id: string; items: { sha256: string }[] };
      expect(request.items.map((i) => i.sha256)).toContain(sha256(FRPC));
      expect(request.items.length).toBeLessThanOrEqual(16);
    });

    it('stores an upload only for requested, hash-verified entries, analyzes it and re-evaluates the host', async () => {
      const pending = (await report(null)).body.requests[0] as { id: string; items: { sha256: string }[] };
      const other = Buffer.from('not requested');
      const tar = makeTar([
        { name: sha256(FRPC), data: FRPC },
        { name: sha256(other), data: other },
        ...(pending.items.length > 1 ? [{ name: pending.items.find((i) => i.sha256 !== sha256(FRPC))!.sha256, data: Buffer.from('wrong content') }] : []),
        { name: 'errors.json', data: Buffer.from('[]') },
      ]);
      const res = await fetch(`${t.url}/api/sensor/artifacts/${pending.id}`, { method: 'PUT', headers: { authorization: `Bearer ${credential}` }, body: tar });
      expect(res.status).toBe(204);
      await t.app.idle();

      expect(t.analyzer.batches.flat().map((i) => i.sha256)).toEqual([sha256(FRPC)]);
      const binary = await ask<InspectionBinaryDto>('GET', `/binaries/${sha256(FRPC)}`);
      expect(binary.body.factsState).toBe('analyzed');
      expect(binary.body.facts?.goPath).toContain('frp');
      expect(await t.app.binaries.get(sha256(other))).toBeNull();

      const findings = await ask<InspectionPage<InspectionFindingDto>>('GET', '/findings', admin, { active: 'true', limit: '200' });
      const tunnel = findings.body.items.find((f) => f.category === 'tunnel' && f.grade === 'definite');
      expect(tunnel).toBeDefined();
      const detail = await ask<{ evidence: unknown[]; processes: { comm: string }[] }>('GET', `/findings/${tunnel?.id}`);
      expect(detail.body.evidence.length).toBeGreaterThan(0);
      expect(detail.body.processes.map((p) => p.comm)).toContain('frpc');

      // Overview counts leave plainly allowed categories (weak devtools noise) out.
      const overview = await ask<InspectionOverviewDto>('GET', '/overview', admin);
      const all = await ask<InspectionPage<InspectionFindingDto>>('GET', '/findings', admin, { active: 'true', limit: '200' });
      const counted = all.body.items.filter((f) => !f.allowed || f.grey);
      expect(all.body.items.some((f) => f.allowed && !f.grey)).toBe(true);
      expect(Object.values(overview.body.counts.activeFindings).reduce((a, b) => a + b, 0)).toBe(counted.length);
      // …and so does the list with allowed=false; allowed=true is the rest.
      const notAllowed = await ask<InspectionPage<InspectionFindingDto>>('GET', '/findings', admin, { active: 'true', allowed: 'false', limit: '200' });
      expect(notAllowed.body.items.map((f) => f.id).sort()).toEqual(counted.map((f) => f.id).sort());
      const onlyAllowed = await ask<InspectionPage<InspectionFindingDto>>('GET', '/findings', admin, { active: 'true', allowed: 'true', limit: '200' });
      expect(onlyAllowed.body.items.length + notAllowed.body.items.length).toBe(all.body.items.length);
      expect((await ask('GET', '/findings', admin, { allowed: 'yes' })).status).toBe(400);

      // The retried upload of an answered request is harmless.
      const again = await fetch(`${t.url}/api/sensor/artifacts/${pending.id}`, { method: 'PUT', headers: { authorization: `Bearer ${credential}` }, body: tar });
      expect(again.status).toBe(204);
      const missing = await fetch(`${t.url}/api/sensor/artifacts/${randomUUID()}`, { method: 'PUT', headers: { authorization: `Bearer ${credential}` }, body: tar });
      expect(missing.status).toBe(404);
    });

    it('a human verdict decides a binary and changes the findings; DELETE withdraws it', async () => {
      const before = await ask<{ counts: { undecidedBinaries: number } }>('GET', '/overview', userAdmin);
      expect(before.status).toBe(200);
      const undecided = await ask<InspectionPage<InspectionBinaryDto>>('GET', '/binaries', admin, { state: 'undecided' });
      expect(undecided.body.items.map((b) => b.sha256)).toContain(MYSTERY);

      expect((await ask('PUT', `/binaries/${MYSTERY}/verdict`, userAdmin, {}, { category: 'tunnel', family: null, explainsProcess: false, note: '' })).status).toBe(403);
      expect((await ask('PUT', `/binaries/${MYSTERY}/verdict`, admin, {}, { category: 'nonsense', family: null, explainsProcess: false, note: '' })).status).toBe(400);
      expect((await ask('PUT', `/binaries/${'e'.repeat(64)}/verdict`, admin, {}, { category: 'tunnel', family: null, explainsProcess: false, note: '' })).status).toBe(404);
      expect((await ask('DELETE', `/binaries/${MYSTERY}/verdict`, admin)).status).toBe(404);

      const impersonated = caller(Role.Admin, 'alice-as', randomUUID());
      const put = await ask<InspectionBinaryDto>('PUT', `/binaries/${MYSTERY}/verdict`, impersonated, {}, { category: 'tunnel', family: null, explainsProcess: false, note: 'seen it' });
      expect(put.status).toBe(200);
      expect(put.body.verdict).toMatchObject({ by: 'human', producer: 'alice-as', category: 'tunnel' });
      const log = await t.app.db.selectFrom('admin_log').selectAll().where('action', '=', 'verdict.put').execute();
      expect(log[0]).toMatchObject({ actor_username: 'alice-as', impersonator_id: impersonated.impersonatorId });
      // A fixed-function binary explained as benign takes its processes out of the undecided groups.
      expect((await ask('PUT', `/binaries/${'2'.repeat(64)}/verdict`, admin, {}, { category: 'benign', family: null, explainsProcess: true, note: 'sshd' })).status).toBe(200);
      await t.app.idle();

      const decided = await ask<InspectionPage<InspectionBinaryDto>>('GET', '/binaries', admin, { state: 'decided' });
      expect(decided.body.items.map((b) => b.sha256)).toContain(MYSTERY);
      const findings = await ask<InspectionPage<InspectionFindingDto>>('GET', '/findings', admin, { active: 'true', limit: '200' });
      expect(findings.body.items.some((f) => f.subject.kind === 'binary' && f.subject.key === MYSTERY && f.category === 'tunnel' && f.grade === 'definite')).toBe(true);
      const after = await ask<{ counts: { undecidedBinaries: number } }>('GET', '/overview', admin);
      expect(after.body.counts.undecidedBinaries).toBeLessThan(before.body.counts.undecidedBinaries);

      expect((await ask<InspectionBinaryDto>('DELETE', `/binaries/${MYSTERY}/verdict`, admin)).body.verdict).toBeNull();
      await t.app.idle();
      const gone = await ask<InspectionPage<InspectionFindingDto>>('GET', '/findings', admin, { active: 'true', limit: '200' });
      expect(gone.body.items.some((f) => f.subject.kind === 'binary' && f.subject.key === MYSTERY)).toBe(false);
    });

    it('marks findings inactive when the next snapshot no longer shows them', async () => {
      const snapshot = fixtureSnapshot(FRPC, '2026-12-08T00:05:00Z');
      snapshot.processes = snapshot.processes.filter((p) => p.comm !== 'xmrig' && p.comm !== 'frpc');
      expect((await report(snapshot)).status).toBe(200);
      await t.app.idle();
      const inactive = await ask<InspectionPage<InspectionFindingDto>>('GET', '/findings', admin, { active: 'false', limit: '200' });
      expect(inactive.body.items.some((f) => f.category === 'mining')).toBe(true);
      const active = await ask<InspectionPage<InspectionFindingDto>>('GET', '/findings', admin, { active: 'true', limit: '200' });
      expect(active.body.items.some((f) => f.category === 'mining')).toBe(false);
      expect((await ask<InspectionPage<InspectionFindingDto>>('GET', '/findings', admin, { limit: '1' })).body.nextCursor).not.toBeNull();
    });

    it('queues a model investigation and checks roles on every route', async () => {
      expect((await ask('POST', `/binaries/${MYSTERY}/investigate`, userAdmin)).status).toBe(403);
      const queued = await ask('POST', `/binaries/${MYSTERY}/investigate`, admin);
      expect(queued).toEqual({ status: 202, body: { queued: true } });
      expect((await ask('GET', '/overview', caller(Role.User))).status).toBe(403);
      expect((await ask('GET', '/knowledge-base', userAdmin)).status).toBe(200);
      expect((await ask('GET', '/nope', admin)).status).toBe(404);
      expect((await ask('PATCH' as never, '/sensors', admin)).status).toBe(405);
      const sensors = await ask<{ id: string; state: string }[]>('GET', '/sensors', userAdmin);
      expect(sensors.body[0]).toMatchObject({ id: sensorId, serverName: 'lab-1' });
      expect((await ask('DELETE', `/sensors/${sensorId}`, userAdmin)).status).toBe(403);
      expect((await ask('DELETE', `/sensors/${sensorId}`, admin)).status).toBe(204);
      expect((await post(`${t.url}/api/sensor/report`, { runId, seq: 1, hello, dropped: 0, snapshot: null }, { authorization: `Bearer ${credential}` })).status).toBe(401);
      expect(await t.app.db.selectFrom('host_snapshots').select('sensor_id').execute()).toHaveLength(0);
    });
  });
});
