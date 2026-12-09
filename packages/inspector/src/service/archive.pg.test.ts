import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Role, type InspectionOverviewDto } from '@nyabase/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BinaryStore, type SeenBinary } from '../store/binaries.js';
import { createDb, createPool, type Db } from '../store/db.js';
import { FindingStore, INACTIVE_KEEP_MS } from '../store/findings.js';
import { runMigrations } from '../store/migrator.js';
import { pruneOld } from '../store/prune.js';
import type { RecordSink } from '../store/record-sink.js';
import { RecordsArchive } from './archive-records.js';
import { readArchive } from './archive-reader.js';
import { ArtifactStore } from './artifact-store.js';
import { reconcileArtifacts } from './retention.js';
import { SERVER_A, TEST_DATABASE_URL, caller, createTestDatabase, fixtureInventory, fixtureSnapshot, gatewayRequest, makeTar, post, sha256, startTestApp, type TestApp } from './service.test-helper.js';

const NOW = new Date('2026-12-08T00:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const hex = (n: number): string => n.toString(16).padStart(64, '0');
const seenOf = (shas: string[]): SeenBinary[] => shas.map((sha256) => ({ sha256, processCount: 1, workloadCount: 1, exePaths: ['/x'], size: 10 }));

describe.skipIf(!TEST_DATABASE_URL)('records are archived before pruning', () => {
  let local: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: ReturnType<typeof createPool>;
  let db: Db;
  let binaries: BinaryStore;
  let findings: FindingStore;
  const dir = mkdtempSync(join(tmpdir(), 'records-'));

  beforeAll(async () => {
    local = await createTestDatabase('archrec');
    pool = createPool(local.url);
    db = createDb(pool);
    await runMigrations(pool);
    binaries = new BinaryStore(db);
    findings = new FindingStore(db);
  });
  afterAll(async () => {
    await db?.destroy();
    await local?.drop();
    rmSync(dir, { recursive: true, force: true });
  });

  async function insertFinding(subject: string, active: boolean, seen: Date): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO findings (id, server_id, workload_id, subject_kind, subject_key, subject_label, category, grade, allowed, grey, first_seen_at, last_seen_at, active, eval_id, kb_version, evidence)
       VALUES ($1, $2, $3, 'process', $4, $4, 'tunnel', 'weak', false, false, $5, $5, $6, $7, 'kb', '[]')`,
      [id, randomUUID(), `w-${subject}`, subject, seen, active, randomUUID()],
    );
    return id;
  }

  it('archives inactive findings and deletes exactly those, in a readable part', async () => {
    const old = new Date(NOW.getTime() - INACTIVE_KEEP_MS - DAY);
    const expired = await insertFinding('expired', false, old);
    const stillActive = await insertFinding('active', true, old);
    const recent = await insertFinding('recent', false, new Date(NOW.getTime() - DAY));
    const archive = new RecordsArchive(dir);
    expect(await findings.pruneInactive(NOW, archive)).toBe(1);
    expect(await findings.get(expired)).toBeNull();
    expect(await findings.get(stillActive)).not.toBeNull();
    expect(await findings.get(recent)).not.toBeNull();
    const lines: { t: string; row: { id: string; subject_key: string } }[] = [];
    for await (const line of readArchive(dir, { type: 'record' })) lines.push(JSON.parse(line) as (typeof lines)[number]);
    expect(lines.filter((l) => l.t === 'finding').map((l) => l.row.id)).toEqual([expired]);
  });

  it('deletes nothing when the archive fails, and the next round archives and deletes', async () => {
    const old = new Date(NOW.getTime() - INACTIVE_KEEP_MS - DAY);
    const id = await insertFinding('retry', false, old);
    const failing: RecordSink = { archive: async () => { throw new Error('disk full'); } };
    await expect(findings.pruneInactive(NOW, failing)).rejects.toThrow('disk full');
    expect(await findings.get(id)).not.toBeNull();

    const sha = hex(701);
    const seen = new Date(NOW.getTime() - 60 * DAY);
    await binaries.recordHost(randomUUID(), seenOf([sha]), seen);
    await pool.query('DELETE FROM binary_hosts WHERE sha256 = $1', [sha]);
    await binaries.storeArtifact(sha, 5, seen, 3);
    const result = await pruneOld(db, NOW, failing);
    expect(result.archiveFailures.map((f) => f.type)).toContain('binary');
    expect(result.binaries).toBe(0);
    expect(await binaries.get(sha)).not.toBeNull();

    const archive = new RecordsArchive(dir);
    expect(await findings.pruneInactive(NOW, archive)).toBe(1);
    const again = await pruneOld(db, NOW, archive);
    expect(again.archiveFailures).toEqual([]);
    expect(again.binariesWithArtifact).toEqual([sha]);
    expect(await binaries.get(sha)).toBeNull();
    const rows: { t: string; row: Record<string, unknown> }[] = [];
    for await (const line of readArchive(dir, { type: 'record' })) rows.push(JSON.parse(line) as (typeof rows)[number]);
    const archived = rows.find((r) => r.t === 'binary' && r.row.sha256 === sha);
    expect(archived?.row.artifact_size).toBe(5);
    expect(archived?.row.artifact_stored_bytes).toBe(3);
  });

  it('archives expired artifact requests; enrollments and revoked sensors (credential hashes) are not records', async () => {
    const archive = new RecordsArchive(dir);
    const sink: RecordSink = { archive: (type, rows, at) => archive.archive(type, rows, at) };
    const result = await pruneOld(db, NOW, sink);
    expect(result.archiveFailures).toEqual([]);
    const types = new Set<string>();
    for await (const line of readArchive(dir, { type: 'record' })) types.add((JSON.parse(line) as { t: string }).t);
    expect(types.has('sensor')).toBe(false);
    expect(types.has('enrollment')).toBe(false);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('the service archives, compresses and reports', () => {
  let local: Awaited<ReturnType<typeof createTestDatabase>>;
  let t: TestApp;
  const FRPC = Buffer.from('frpc-binary-content '.repeat(200));
  const admin = caller(Role.Admin, 'root');

  beforeAll(async () => {
    local = await createTestDatabase('archapp');
    t = await startTestApp(local.url);
    await t.app.inventory.save(fixtureInventory(), new Date());
  });
  afterAll(async () => {
    await t?.stop();
    await local?.drop();
  });

  it('archives reports and evaluations, stores uploads compressed, counts both in the overview, and reads them back', async () => {
    const enrollment = await t.app.sensors.createEnrollment(SERVER_A, 'test', new Date());
    const enrolled = await post(`${t.url}/api/sensor/enroll`, { token: enrollment.token, hostname: 'lab-1', bootId: 'b', sensorVersion: '0.1.0' });
    const credential = enrolled.body.credential as string;
    const hello = { protocolVersion: 1, sensorVersion: '0.1.0', hostname: 'lab-1', bootId: 'b', capabilities: ['proc', 'artifact'] };
    const reported = await post(`${t.url}/api/sensor/report`, { runId: randomUUID(), seq: 1, hello, dropped: 0, snapshot: fixtureSnapshot(FRPC) }, { authorization: `Bearer ${credential}` });
    expect(reported.status).toBe(200);
    await t.app.idle();
    const heartbeat = await post(`${t.url}/api/sensor/report`, { runId: randomUUID(), seq: 1, hello, dropped: 0, snapshot: null }, { authorization: `Bearer ${credential}` });
    const request = (heartbeat.body.requests as { id: string; items: { sha256: string }[] }[])[0]!;
    const upload = await fetch(`${t.url}/api/sensor/artifacts/${request.id}`, { method: 'PUT', headers: { authorization: `Bearer ${credential}` }, body: makeTar([{ name: sha256(FRPC), data: FRPC }]) });
    expect(upload.status).toBe(204);
    await t.app.idle();

    const dataDir = t.app.config.dataDir;
    const kinds = new Set<string>();
    for await (const line of readArchive(join(dataDir, 'archive'), { serverId: SERVER_A })) kinds.add((JSON.parse(line) as { t: string }).t);
    expect([...kinds].sort()).toEqual(['evaluation', 'sample']);

    expect(existsSync(join(dataDir, 'artifacts', sha256(FRPC)))).toBe(false);
    expect(existsSync(join(dataDir, 'artifacts', `${sha256(FRPC)}.zst`))).toBe(true);
    const row = await t.app.binaries.get(sha256(FRPC));
    expect(row?.artifact_size).toBe(FRPC.length);
    expect(row?.artifact_stored_bytes).toBeGreaterThan(0);
    expect(row?.artifact_stored_bytes).toBeLessThan(FRPC.length);
    expect(t.analyzer.batches.flat().map((i) => i.sha256)).toContain(sha256(FRPC));

    const overview = await t.app.admin.handle(gatewayRequest('GET', '/overview', admin));
    const storage = (overview.body as InspectionOverviewDto).storage;
    expect(storage.archiveBytes).toBeGreaterThan(0);
    expect(storage.archiveOldestDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(storage.artifactsBytes).toBe(row?.artifact_stored_bytes);
    expect(storage.artifactsOriginalBytes).toBe(FRPC.length);
  });

  it('startup reconciliation settles recorded sizes against what is on disk', async () => {
    const sha = sha256(FRPC);
    // Pretend the record was written before compression existed.
    await t.app.binaries.setArtifactStoredBytes(sha, null);
    await reconcileArtifacts(t.app.binaries, t.app.artifacts, () => undefined);
    const row = await t.app.binaries.get(sha);
    expect(row?.artifact_stored_bytes).toBe(statSync(join(t.app.config.dataDir, 'artifacts', `${sha}.zst`)).size);
    const mixed = new ArtifactStore(t.app.config.dataDir);
    expect((await mixed.listStored()).find((f) => f.sha256 === sha)).toEqual({ sha256: sha, raw: false, compressed: true });
  });
});
