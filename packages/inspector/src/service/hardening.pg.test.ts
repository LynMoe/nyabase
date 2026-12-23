import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { InspectionSnapshot } from '@nyabase/common';
import { BinaryStore, MAX_SOLO_FAILURES, type SeenBinary } from '../store/binaries.js';
import { createDb, createPool, type Db } from '../store/db.js';
import { FindingStore } from '../store/findings.js';
import { runMigrations } from '../store/migrator.js';
import { pruneOld } from '../store/prune.js';
import { ArtifactRequestStore } from '../store/requests.js';
import { SensorStore, liveSnapshots } from '../store/sensors.js';
import {
  SERVER_A, TEST_DATABASE_URL, createTestDatabase, fixtureInventory, fixtureSnapshot, makeTar, post, sha256, startTestApp, type TestApp,
} from './service.test-helper.js';

const NOW = new Date('2026-12-08T00:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const hex = (n: number): string => n.toString(16).padStart(64, '0');
const seenOf = (shas: string[]): SeenBinary[] => shas.map((sha256) => ({ sha256, processCount: 1, workloadCount: 1, exePaths: ['/x'], size: 10 }));

async function until(condition: () => boolean | Promise<boolean>, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe.skipIf(!TEST_DATABASE_URL)('stores', () => {
  let local: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: ReturnType<typeof createPool>;
  let db: Db;
  let binaries: BinaryStore;
  let sensors: SensorStore;
  let findings: FindingStore;
  let requests: ArtifactRequestStore;

  beforeAll(async () => {
    local = await createTestDatabase('hstore');
    pool = createPool(local.url);
    db = createDb(pool);
    await runMigrations(pool);
    binaries = new BinaryStore(db);
    sensors = new SensorStore(db);
    findings = new FindingStore(db);
    requests = new ArtifactRequestStore(db);
  });
  afterAll(async () => {
    await db?.destroy();
    await local?.drop();
  });

  async function enroll(serverId: string, at = NOW): Promise<{ sensorId: string; credential: string }> {
    const e = await sensors.createEnrollment(serverId, 'test', at);
    const sensor = await sensors.enroll({ token: e.token, hostname: 'h', bootId: 'b', sensorVersion: '1' }, at);
    if (!sensor) throw new Error('enrollment failed');
    return sensor;
  }

  /** A live sensor for the server with a stored snapshot, a finding, binary_hosts rows and a pending request. */
  async function host(serverId: string, shas: string[]): Promise<string> {
    const enrolled = await enroll(serverId);
    const row = await sensors.authenticate(enrolled.credential);
    if (!row) throw new Error('no sensor');
    const snapshot = fixtureSnapshot(Buffer.from('x')) as InspectionSnapshot;
    await sensors.recordReport(row, { runId: randomUUID(), seq: 1, hello: { protocolVersion: 1, sensorVersion: '1', hostname: 'h', bootId: 'b', capabilities: [] }, dropped: 0, snapshot }, NOW);
    await binaries.recordHost(serverId, seenOf(shas), NOW);
    await findings.applyEvaluation(serverId, randomUUID(), NOW, [{
      workloadId: `w-${serverId}`, subjectKind: 'process', subjectKey: 'k', subjectLabel: 'l', category: 'tunnel', family: null, grade: 'weak', allowed: false, grey: false, kbVersion: 'kb', evidence: [],
    }]);
    await requests.create(row.id, [{ pid: 1, startTicks: '1', sha256: shas[0] as string }], NOW);
    return row.id;
  }

  async function counts(serverId: string): Promise<{ snapshots: number; active: number; hosts: number; pending: number }> {
    const n = async (q: Promise<{ n: string | number }>): Promise<number> => Number((await q).n);
    return {
      snapshots: await n(pool.query('SELECT count(*) n FROM host_snapshots WHERE server_id = $1', [serverId]).then((r) => r.rows[0])),
      active: await n(pool.query('SELECT count(*) n FROM findings WHERE server_id = $1 AND active', [serverId]).then((r) => r.rows[0])),
      hosts: await n(pool.query('SELECT count(*) n FROM binary_hosts WHERE server_id = $1', [serverId]).then((r) => r.rows[0])),
      pending: await n(pool.query(`SELECT count(*) n FROM artifact_requests ar JOIN sensors s ON s.id = ar.sensor_id WHERE s.server_id = $1 AND ar.state = 'pending'`, [serverId]).then((r) => r.rows[0])),
    };
  }

  it('recordHost on several hosts at once does not deadlock', async () => {
    // Every host sees the same binaries in a different order, so row locks would be taken in conflicting orders.
    const shas = Array.from({ length: 150 }, (_, i) => hex(i + 1));
    for (let round = 0; round < 5; round += 1) {
      await Promise.all(Array.from({ length: 7 }, () => binaries.recordHost(randomUUID(), seenOf([...shas].sort(() => Math.random() - 0.5)), NOW)));
    }
    expect((await binaries.get(hex(5)))?.process_count).toBeGreaterThan(0);
  }, 60_000);

  it('concurrent recordHost and touchSeen with shuffled overlapping hashes do not deadlock', async () => {
    const shas = Array.from({ length: 120 }, (_, i) => hex(500 + i));
    const shuffle = (): string[] => [...shas].sort(() => Math.random() - 0.5);
    for (let round = 0; round < 6; round += 1) {
      await Promise.all([
        ...Array.from({ length: 4 }, () => binaries.recordHost(randomUUID(), seenOf(shuffle()), NOW)),
        ...Array.from({ length: 6 }, () => binaries.touchSeen(shuffle().map((sha256) => ({ sha256, size: 42 })), NOW)),
      ]);
    }
    expect((await binaries.get(hex(505)))?.size_bytes).toBe(42);
  }, 60_000);

  it('revoking a sensor ends everything its host last said', async () => {
    const server = randomUUID();
    const sensorId = await host(server, [hex(1101), hex(1102)]);
    expect(await counts(server)).toEqual({ snapshots: 1, active: 1, hosts: 2, pending: 1 });
    expect((await binaries.get(hex(1101)))?.process_count).toBe(1);
    expect(await sensors.revoke(sensorId, NOW)).toBe(true);
    expect(await counts(server)).toEqual({ snapshots: 0, active: 0, hosts: 0, pending: 0 });
    expect((await binaries.get(hex(1101)))?.process_count).toBe(0);
  });

  it('enrolling again treats the previous sensor like a revoke, and per-server reads only see the live sensor', async () => {
    const server = randomUUID();
    const old = await host(server, [hex(201)]);
    // The state an older build left behind: a revoked sensor with its snapshot row.
    const again = await enroll(server);
    expect(await counts(server)).toEqual({ snapshots: 0, active: 0, hosts: 0, pending: 0 });
    const snapshot = fixtureSnapshot(Buffer.from('x'));
    await pool.query(`INSERT INTO host_snapshots (sensor_id, server_id, taken_at, snapshot) VALUES ($1, $2, now(), $3)`, [old, server, JSON.stringify(snapshot)]);
    expect(await liveSnapshots(db).select('host_snapshots.sensor_id').where('host_snapshots.server_id', '=', server).execute()).toEqual([]);
    const row = await sensors.authenticate(again.credential);
    await sensors.recordReport(row as never, { runId: randomUUID(), seq: 1, hello: { protocolVersion: 1, sensorVersion: '1', hostname: 'h', bootId: 'b', capabilities: [] }, dropped: 0, snapshot }, NOW);
    expect((await liveSnapshots(db).select('host_snapshots.sensor_id').where('host_snapshots.server_id', '=', server).execute()).map((r) => r.sensor_id)).toEqual([again.sensorId]);
  });

  it('NUL characters in facts and error strings are stripped instead of failing the write', async () => {
    const sha = hex(301);
    await binaries.recordHost(randomUUID(), seenOf([sha]), NOW);
    const facts = { sha256: sha, rustCrates: ['a\u0000b'], 'k\u0000ey': 'v\u0000' } as never;
    await binaries.saveFacts(sha, facts, 'v1', NOW);
    const row = await binaries.get(sha);
    expect(JSON.stringify(row?.facts)).not.toContain('\\u0000');
    expect((row?.facts as { rustCrates: string[] }).rustCrates).toEqual(['ab']);
    const other = hex(302);
    await binaries.recordHost(randomUUID(), seenOf([other]), NOW);
    await binaries.artifactFailed(other, 'bad\u0000error', NOW);
    expect((await binaries.get(other))?.facts_error).toBe('baderror');
  });

  it('batch failures narrow down to one binary, which fails for good after the solo attempts; analysis failures are not re-fetched', async () => {
    const sha = hex(401);
    await binaries.recordHost(randomUUID(), seenOf([sha]), NOW);
    await binaries.storeArtifact(sha, 10, NOW);
    await binaries.batchFailed([sha], false, 'boom', NOW);
    await binaries.batchFailed([sha], false, 'boom', NOW);
    expect((await binaries.awaitingAnalysis(5)).find((i) => i.sha256 === sha)?.batchFailures).toBe(2);
    for (let i = 1; i < MAX_SOLO_FAILURES; i += 1) expect(await binaries.batchFailed([sha], true, 'boom', NOW)).toEqual([]);
    expect(await binaries.batchFailed([sha], true, 'boom', NOW)).toEqual([sha]);
    const row = await binaries.get(sha);
    expect(row).toMatchObject({ facts_state: 'unavailable', analysis_failed: true });
    const later = new Date(NOW.getTime() + 30 * DAY);
    expect((await binaries.needingArtifact([sha], later, 6 * 3600_000)).has(sha)).toBe(false);
    // A fetch failure, in contrast, is asked for again after the delay.
    const other = hex(402);
    await binaries.recordHost(randomUUID(), seenOf([other]), NOW);
    await binaries.setState([other], 'unavailable', NOW, 'fetch failed');
    expect((await binaries.needingArtifact([other], later, 6 * 3600_000)).has(other)).toBe(true);
  });

  it('prunes old binaries, requests, enrollments and revoked sensors, and keeps what is still referenced', async () => {
    const old = new Date(NOW.getTime() - 60 * DAY);
    const orphan = hex(501);
    const withVerdict = hex(502);
    const running = hex(503);
    const fresh = hex(504);
    await binaries.recordHost(randomUUID(), seenOf([orphan, withVerdict, fresh]), old);
    await binaries.recordHost(randomUUID(), seenOf([running]), old);
    await pool.query('DELETE FROM binary_hosts WHERE sha256 IN ($1, $2, $3)', [orphan, withVerdict, fresh]);
    await pool.query('UPDATE binaries SET last_seen_at = $1 WHERE sha256 = $2', [NOW, fresh]);
    await binaries.storeArtifact(orphan, 5, old);
    await pool.query(`INSERT INTO verdicts (sha256, category, by, producer, at) VALUES ($1, 'tunnel', 'human', 'root', now())`, [withVerdict]);

    const server = randomUUID();
    const sensorId = await host(server, [hex(510)]);
    await sensors.revoke(sensorId, old);
    const live = await enroll(randomUUID(), old);
    await requests.complete((await pool.query(`SELECT id FROM artifact_requests LIMIT 1`)).rows[0].id as string, 'done', null, old).catch(() => false);
    await pool.query(`UPDATE artifact_requests SET state = 'expired', completed_at = $1`, [old]);
    await sensors.createEnrollment(randomUUID(), 'test', old);

    const result = await pruneOld(db, NOW);
    expect(result.binariesWithArtifact).toEqual([orphan]);
    expect(await binaries.get(orphan)).toBeNull();
    expect(await binaries.get(withVerdict)).not.toBeNull();
    expect(await binaries.get(running)).not.toBeNull();
    expect(await binaries.get(fresh)).not.toBeNull();
    expect(result.requests).toBeGreaterThan(0);
    expect(result.enrollments).toBeGreaterThanOrEqual(2);
    expect(result.sensors).toBe(1);
    expect((await pool.query('SELECT count(*)::int n FROM sensors WHERE id = $1', [sensorId])).rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int n FROM sensors WHERE id = $1', [live.sensorId])).rows[0].n).toBe(1);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('analysis worker and app', () => {
  let local: Awaited<ReturnType<typeof createTestDatabase>>;
  let t: TestApp;

  beforeAll(async () => {
    local = await createTestDatabase('happ');
    t = await startTestApp(local.url, { artifactsMaxBytes: 500 });
    await t.app.inventory.save(fixtureInventory(), new Date());
  });
  afterAll(async () => {
    await t?.stop();
    await local?.drop();
  });

  async function addArtifact(data: Buffer, seenAt: Date): Promise<string> {
    const sha = sha256(data);
    const tar = `${t.app.artifacts.tmpDir}/${sha}.tar`;
    writeFileSync(tar, makeTar([{ name: sha, data }]));
    await t.app.artifacts.ingestTar(tar, new Set([sha]), 100);
    await t.app.binaries.recordHost(randomUUID(), [{ sha256: sha, processCount: 1, workloadCount: 1, exePaths: ['/x'], size: data.length }], seenAt);
    await t.app.binaries.storeArtifact(sha, data.length, seenAt);
    return sha;
  }

  async function drain(until_: () => Promise<boolean>): Promise<void> {
    for (let i = 0; i < 20 && !(await until_()); i += 1) {
      t.app.analysis.wake();
      await t.app.analysis.idle();
    }
  }

  it('a binary that kills every batch is isolated and failed; the others still get their facts', async () => {
    const poison = await addArtifact(Buffer.from('poison-binary'), new Date('2026-12-08T00:00:03Z'));
    const goodA = await addArtifact(Buffer.from('good-a'), new Date('2026-12-08T00:00:02Z'));
    const goodB = await addArtifact(Buffer.from('good-b'), new Date('2026-12-08T00:00:01Z'));
    t.analyzer.poison.add(poison);
    await drain(async () => (await t.app.binaries.get(poison))?.facts_state === 'unavailable');
    expect(await t.app.binaries.get(poison)).toMatchObject({ facts_state: 'unavailable', analysis_failed: true });
    await drain(async () => (await t.app.binaries.get(goodB))?.facts_state === 'analyzed');
    expect((await t.app.binaries.get(goodA))?.facts_state).toBe('analyzed');
    expect((await t.app.binaries.get(goodB))?.facts_state).toBe('analyzed');
  });

  it('facts with a NUL character are stored; one item that cannot be saved fails alone', async () => {
    const nul = await addArtifact(Buffer.from('nul-facts'), new Date('2026-12-08T00:00:10Z'));
    const unsaveable = await addArtifact(Buffer.from('unsaveable'), new Date('2026-12-08T00:00:09Z'));
    const fine = await addArtifact(Buffer.from('fine-one'), new Date('2026-12-08T00:00:08Z'));
    t.analyzer.nulFacts.add(nul);
    const real = t.app.binaries.saveFacts.bind(t.app.binaries);
    const spy = vi.spyOn(t.app.binaries, 'saveFacts').mockImplementation(async (sha, ...rest) => {
      if (sha === unsaveable) throw new Error('simulated storage failure');
      return real(sha, ...rest);
    });
    try {
      await drain(async () => (await t.app.binaries.get(fine))?.facts_state === 'analyzed');
    } finally {
      spy.mockRestore();
    }
    expect((await t.app.binaries.get(nul))?.facts_state).toBe('analyzed');
    expect(((await t.app.binaries.get(nul))?.facts as { rustCrates: string[] }).rustCrates).toEqual(['cratename']);
    expect(await t.app.binaries.get(unsaveable)).toMatchObject({ facts_state: 'unavailable', analysis_failed: true });
    expect((await t.app.binaries.get(unsaveable))?.facts_error).toContain('simulated storage failure');
    expect((await t.app.binaries.get(fine))?.facts_state).toBe('analyzed');
  });

  it('stops asking for executables while pending artifacts exceed the cap', async () => {
    const big = await addArtifact(Buffer.alloc(600, 7), new Date('2026-12-08T00:01:00Z'));
    t.analyzer.hang = true; // keep it pending
    expect((await t.app.binaries.pendingArtifactBytes())).toBeGreaterThan(500);
    const enrollment = await t.app.sensors.createEnrollment(SERVER_A, 'test', t.clock.now);
    const res = await post(`${t.url}/api/sensor/enroll`, { token: enrollment.token, hostname: 'lab-1', bootId: 'b', sensorVersion: '0.1.0' });
    const hello = { protocolVersion: 1, sensorVersion: '0.1.0', hostname: 'lab-1', bootId: 'b', capabilities: ['proc', 'artifact'] };
    const report = await post(`${t.url}/api/sensor/report`, { runId: randomUUID(), seq: 1, hello, dropped: 0, snapshot: fixtureSnapshot(Buffer.from('frpc-cap')) }, { authorization: `Bearer ${res.body.credential as string}` });
    expect(report.status).toBe(200);
    await t.app.processor.idle();
    expect(report.body.requests).toEqual([]);
    expect(await t.app.requests.pendingCount()).toBe(0);
    expect(big).toBeTruthy();
  });

  it('stopping aborts the running analyzer batch and returns promptly', async () => {
    const hanging = await addArtifact(Buffer.from('hanging'), new Date('2026-12-08T00:02:00Z'));
    t.analyzer.hang = true;
    t.app.analysis.wake();
    await until(() => t.analyzer.batches.some((b) => b.some((i) => i.sha256 === hanging)));
    const started = Date.now();
    await t.app.analysis.stop();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(t.analyzer.aborted).toBe(true);
    // A batch interrupted by shutdown is nobody's fault.
    expect(await t.app.binaries.get(hanging)).toMatchObject({ facts_state: 'pending', analysis_batch_failures: 0 });
  });

  it('a pool error is logged instead of crashing the process', () => {
    expect(() => t.app.pool.emit('error', new Error('terminating connection due to administrator command'))).not.toThrow();
  });
});
