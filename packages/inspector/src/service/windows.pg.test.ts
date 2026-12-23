import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zInspectionSnapshot, type InspectionSnapshot } from '@nyabase/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../store/db.js';
import { defaultMigrationsDir, runMigrations } from '../store/migrator.js';
import { NO_ARCHIVE, type ScanArchiveSink } from './archive-sink.js';
import { SERVER_A, TEST_DATABASE_URL, createTestDatabase, fixtureInventory, fixtureSnapshot, post, startTestApp, type TestApp } from './service.test-helper.js';

const FRPC = Buffer.from('frpc-for-windows');
const SHORT_LIVED = 'c'.repeat(64);
const hello = { protocolVersion: 1, sensorVersion: '0.1.0', hostname: 'lab-1', bootId: 'b', capabilities: ['proc', 'artifact'] };

/** The fixture snapshot, optionally with one more workload process (seen only in the samples that include it). */
function sample(takenAt: string, withShortLived: boolean): InspectionSnapshot {
  const snapshot = zInspectionSnapshot.parse(fixtureSnapshot(FRPC, takenAt));
  const template = snapshot.processes.find((p) => p.comm === 'mystery');
  if (withShortLived && template?.exe) {
    snapshot.processes.push({ ...template, pid: 141, startTicks: '1141', comm: 'shortlived', exe: { ...template.exe, sha256: SHORT_LIVED, ino: '1141' } });
  }
  return snapshot;
}

function recorder(): ScanArchiveSink & { samples: string[]; evaluations: { from: string; to: string; samples: number }[] } {
  const samples: string[] = [];
  const evaluations: { from: string; to: string; samples: number }[] = [];
  return {
    ...NO_ARCHIVE, samples, evaluations,
    sample: async (e) => void samples.push(e.snapshot.takenAt),
    evaluation: async (e) => void evaluations.push(e.window),
  };
}

describe.skipIf(!TEST_DATABASE_URL)('evaluation windows', () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let t: TestApp;
  let credential = '';
  let sensorId = '';
  let seq = 0;
  const runId = randomUUID();
  const archive = recorder();

  const send = async (url: string, snapshot: InspectionSnapshot): Promise<void> => {
    seq += 1;
    const res = await post(`${url}/api/sensor/report`, { runId, seq, hello, dropped: 0, snapshot }, { authorization: `Bearer ${credential}` });
    expect(res.status).toBe(200);
  };
  const row = () => t.app.db.selectFrom('host_snapshots').selectAll().where('server_id', '=', SERVER_A).executeTakeFirstOrThrow();

  beforeAll(async () => {
    database = await createTestDatabase('windows');
    t = await startTestApp(database.url, { evaluationIntervalSeconds: 3600, archive });
    await t.app.inventory.save(fixtureInventory(), new Date());
    const enrolled = await t.app.sensors.createEnrollment(SERVER_A, 'tester', t.clock.now);
    const res = await post(`${t.url}/api/sensor/enroll`, { token: enrolled.token, hostname: 'lab-1', bootId: 'b', sensorVersion: '0.1.0' });
    credential = res.body.credential as string;
    sensorId = res.body.sensorId as string;
  });
  afterAll(async () => {
    await t?.stop();
    await database?.drop();
  });

  it('evaluates the first report at once, then merges reports into one window evaluated on flush', async () => {
    await send(t.url, sample('2026-12-08T00:00:00Z', false));
    await t.app.idle();
    const first = await row();
    expect(first.evaluated_at).not.toBeNull();
    expect(first.window_samples).toBe(1);
    expect(first.pending_samples).toBe(0);
    // Nothing is waiting for an artifact request that would hide the next one.
    const open = await t.app.requests.open(sensorId);
    if (open) await t.app.requests.complete(open.id, 'done', null, t.clock.now);

    await send(t.url, sample('2026-12-08T00:01:00Z', true));
    await t.app.idle();
    // The artifact request is created on this report, not when the window closes.
    const request = await t.app.requests.open(sensorId);
    expect(request?.items.map((i) => i.sha256)).toContain(SHORT_LIVED);
    await send(t.url, sample('2026-12-08T00:02:00Z', false));
    await t.app.idle();

    const pending = await row();
    expect(pending.pending_samples).toBe(2);
    expect(pending.window_samples).toBe(1);
    expect(pending.evaluated_at?.getTime()).toBe(first.evaluated_at?.getTime());
    expect(await t.app.binaries.hostsRunning(SHORT_LIVED)).toEqual([]);

    const evaluationsBefore = archive.evaluations.length;
    await t.app.processor.flush(SERVER_A);
    await t.app.idle();
    const done = await row();
    expect(archive.evaluations.length).toBe(evaluationsBefore + 1);
    expect(archive.evaluations.at(-1)).toEqual({ from: '2026-12-08T00:01:00.000Z', to: '2026-12-08T00:02:00.000Z', samples: 2 });
    expect(done.window_samples).toBe(2);
    expect(done.pending_samples).toBe(0);
    expect(done.pending_window).toBeNull();
    expect(done.taken_at.toISOString()).toBe('2026-12-08T00:02:00.000Z');
    const merged = zInspectionSnapshot.parse(done.snapshot);
    expect(merged.processes.find((p) => p.comm === 'shortlived')?.exited).toBe(true);
    expect(merged.processes.find((p) => p.comm === 'sshd')?.exited).toBeUndefined();
    // The evaluation saw the process that was only in the first report of the window.
    expect(await t.app.binaries.hostsRunning(SHORT_LIVED)).toEqual([SERVER_A]);
    expect(archive.samples).toEqual(['2026-12-08T00:00:00Z', '2026-12-08T00:01:00Z', '2026-12-08T00:02:00Z']);
  });

  it('a boot change evaluates the old window and starts a new one; a late report is not merged', async () => {
    const before = await row();
    const rebooted = sample('2026-12-08T00:10:00Z', false);
    rebooted.host.bootId = 'boot-2';
    await send(t.url, rebooted);
    await t.app.idle();
    const after = await row();
    expect(after.pending_samples).toBe(1);
    expect(after.evaluated_at?.getTime()).toBeGreaterThanOrEqual(before.evaluated_at?.getTime() ?? 0);
    const late = sample('2026-12-08T00:05:00Z', false);
    late.host.bootId = 'boot-2';
    await send(t.url, late);
    await t.app.idle();
    expect((await row()).pending_samples).toBe(1);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('an unevaluated window is never thrown away', () => {
  it('merges reports into the pending window and folds it forward when the evaluation never finished', async () => {
    const database = await createTestDatabase('windows_unevaluated');
    const t = await startTestApp(database.url, { evaluationIntervalSeconds: 3600 });
    try {
      await t.app.inventory.save(fixtureInventory(), new Date());
      const enrolled = await t.app.sensors.createEnrollment(SERVER_A, 'tester', t.clock.now);
      const enroll = await post(`${t.url}/api/sensor/enroll`, { token: enrolled.token, hostname: 'lab-1', bootId: 'b', sensorVersion: '0.1.0' });
      const headers = { authorization: `Bearer ${enroll.body.credential as string}` };
      const runId = randomUUID();
      let seq = 0;
      const send = async (snapshot: InspectionSnapshot): Promise<void> => {
        seq += 1;
        await post(`${t.url}/api/sensor/report`, { runId, seq, hello, dropped: 0, snapshot }, headers);
        await t.app.idle();
      };
      const row = () => t.app.db.selectFrom('host_snapshots').selectAll().executeTakeFirstOrThrow();
      await send(sample('2026-12-08T00:00:00Z', false));
      await send(sample('2026-12-08T00:01:00Z', true));
      await send(sample('2026-12-08T00:02:00Z', false));
      // The window is promoted and its evaluation never completes (evaluated_at stays null),
      // while the previous evaluation document stays in place so cross-host triage / flag episodes do not flap.
      const beforePromote = await row();
      expect(beforePromote.evaluation).not.toBeNull();
      await t.app.sensors.promotePending(SERVER_A);
      const afterPromote = await row();
      expect(afterPromote.window_samples).toBe(2);
      expect(afterPromote.evaluated_at).toBeNull();
      expect(afterPromote.evaluation).toEqual(beforePromote.evaluation);
      // A report arriving now merges into the pending window; it does not replace the unevaluated one.
      await send(sample('2026-12-08T00:03:00Z', false));
      await send(sample('2026-12-08T00:04:00Z', false));
      let current = await row();
      expect(current.evaluated_at).toBeNull();
      expect(current.window_samples).toBe(2);
      expect(current.pending_samples).toBe(2);
      // The next promotion folds the unevaluated window and the pending one together.
      await t.app.sensors.promotePending(SERVER_A);
      current = await row();
      expect(current.window_samples).toBe(4);
      expect(current.window_from?.toISOString()).toBe('2026-12-08T00:01:00.000Z');
      expect(zInspectionSnapshot.parse(current.snapshot).processes.find((p) => p.comm === 'shortlived')?.exited).toBe(true);
    } finally {
      await t.stop();
      await database.drop();
    }
  }, 20_000);
});

describe.skipIf(!TEST_DATABASE_URL)('evaluation windows survive a restart', () => {
  it('re-arms the timer of a pending window from the stored start', async () => {
    const database = await createTestDatabase('windows_restart');
    let first: TestApp | null = null;
    let second: TestApp | null = null;
    try {
      first = await startTestApp(database.url, { evaluationIntervalSeconds: 2 });
      await first.app.inventory.save(fixtureInventory(), new Date());
      const enrolled = await first.app.sensors.createEnrollment(SERVER_A, 'tester', first.clock.now);
      const enroll = await post(`${first.url}/api/sensor/enroll`, { token: enrolled.token, hostname: 'lab-1', bootId: 'b', sensorVersion: '0.1.0' });
      const headers = { authorization: `Bearer ${enroll.body.credential as string}` };
      const runId = randomUUID();
      await post(`${first.url}/api/sensor/report`, { runId, seq: 1, hello, dropped: 0, snapshot: sample('2026-12-08T00:00:00Z', false) }, headers);
      await first.app.idle();
      await post(`${first.url}/api/sensor/report`, { runId, seq: 2, hello, dropped: 0, snapshot: sample('2026-12-08T00:01:00Z', true) }, headers);
      await first.app.idle();
      await first.stop();
      const pool = createPool(database.url);
      const stopped = await pool.query('SELECT pending_samples, window_samples FROM host_snapshots');
      await pool.end();
      expect(stopped.rows[0]).toEqual({ pending_samples: 1, window_samples: 1 });
      first = null;

      second = await startTestApp(database.url, { evaluationIntervalSeconds: 2 });
      const deadline = Date.now() + 8000;
      let pending = 1;
      while (Date.now() < deadline && pending > 0) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await second.app.idle();
        pending = (await second.app.db.selectFrom('host_snapshots').select('pending_samples').executeTakeFirstOrThrow()).pending_samples;
      }
      expect(pending).toBe(0);
      await second.app.idle();
      const evaluated = await second.app.db.selectFrom('host_snapshots').select(['taken_at', 'evaluated_at']).executeTakeFirstOrThrow();
      expect(evaluated.taken_at.toISOString()).toBe('2026-12-08T00:01:00.000Z');
      expect(evaluated.evaluated_at).not.toBeNull();
    } finally {
      await first?.stop();
      await second?.stop();
      await database.drop();
    }
  }, 20_000);
});

describe.skipIf(!TEST_DATABASE_URL)('migration 000005', () => {
  it('adds the window columns with neutral defaults to existing rows, and the stored-bytes column', async () => {
    const database = await createTestDatabase('windows_migrate');
    const pool = createPool(database.url);
    try {
      const before = mkdtempSync(join(tmpdir(), 'inspector-migrations-'));
      mkdirSync(before, { recursive: true });
      for (const file of readdirSync(defaultMigrationsDir()).filter((name) => !name.startsWith('000005_'))) cpSync(join(defaultMigrationsDir(), file), join(before, file));
      await runMigrations(pool, before);
      const id = randomUUID();
      await pool.query(`INSERT INTO sensors (id, server_id, hostname, sensor_version, credential_sha256) VALUES ($1, $2, 'h', '1', 'x')`, [id, SERVER_A]);
      await pool.query(`INSERT INTO host_snapshots (sensor_id, server_id, taken_at, snapshot) VALUES ($1, $2, now(), '{}')`, [id, SERVER_A]);
      await pool.query(`INSERT INTO binaries (sha256, first_seen_at, last_seen_at) VALUES ($1, now(), now())`, ['d'.repeat(64)]);
      expect((await runMigrations(pool)).map((m) => m.version)).toEqual(['000005']);
      const rows = await pool.query('SELECT pending_window, pending_since, pending_samples, window_from, window_samples FROM host_snapshots');
      expect(rows.rows[0]).toEqual({ pending_window: null, pending_since: null, pending_samples: 0, window_from: null, window_samples: 1 });
      const binary = await pool.query('SELECT artifact_stored_bytes FROM binaries');
      expect(binary.rows[0]).toEqual({ artifact_stored_bytes: null });
      // A pending window needs its start and sample count, and the other way round.
      await expect(pool.query(`UPDATE host_snapshots SET pending_window = '{}'`)).rejects.toThrow();
      await expect(pool.query(`UPDATE host_snapshots SET pending_samples = 1`)).rejects.toThrow();
      await pool.query(`UPDATE host_snapshots SET pending_window = '{}', pending_since = now(), pending_samples = 1`);
    } finally {
      await pool.end();
      await database.drop();
    }
  });
});
