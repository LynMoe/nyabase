import { cpSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Role, type InspectionBinaryDetailDto, type InspectionBinaryDto, type InspectionOverviewDto, type InspectionPage, type InspectionStatsDto } from '@nyabase/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatClient } from '../llm/client.js';
import { json, createPool, type HostEvaluation, type HostTriageEntry } from '../store/db.js';
import { defaultMigrationsDir, runMigrations } from '../store/migrator.js';
import { TriageStore } from '../store/triage.js';
import { AutoInvestigator } from './auto-investigation.js';
import {
  CONTAINER_ALICE, CONTAINER_BOB, SERVER_A, TEST_DATABASE_URL, caller, createTestDatabase, fixtureInventory, fixtureSnapshot, gatewayRequest, post, sha256, startTestApp, type TestApp,
} from './service.test-helper.js';

const admin = caller(Role.Admin, 'root');
const NOW = new Date('2026-12-08T01:00:00Z');
const SERVER_B = '0b0b0b0b-0000-4000-8000-00000000000b';
const FRPC = Buffer.from('frpc-for-triage');
const sha = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);
const [S1, S2, S3, S4, S5, S6, S7] = [1, 2, 3, 4, 5, 6, 7].map((n) => sha(n + 0xa0));

function entry(key: string, status: HostTriageEntry['status'], extra: Partial<HostTriageEntry> = {}): HostTriageEntry {
  return {
    key, sha256: key.startsWith('nohash:') ? null : key.split('@')[0] as string, interpreter: key.includes('@'), noHash: key.startsWith('nohash:'), status, claim: null,
    profile: 'default:native', clues: [], flags: [], flaggedWorkloads: [], ...extra,
  };
}

async function ask<T = unknown>(t: TestApp, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, query: Record<string, string> = {}, body: unknown = null): Promise<{ status: number; body: T }> {
  const response = await t.app.admin.handle(gatewayRequest(method, path, admin, query, body));
  return { status: response.status, body: response.body as T };
}

async function listShas(t: TestApp, query: Record<string, string>): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await ask<InspectionPage<InspectionBinaryDto>>(t, 'GET', '/binaries', { limit: '2', ...query, ...(cursor ? { cursor } : {}) });
    expect(page.status).toBe(200);
    out.push(...page.body.items.map((b) => b.sha256));
    cursor = page.body.nextCursor ?? undefined;
  } while (cursor);
  return out.sort();
}

async function addBinary(t: TestApp, hash: string, opts: { facts?: boolean } = {}): Promise<void> {
  await t.app.db.insertInto('binaries').values({ sha256: hash, first_seen_at: NOW, last_seen_at: NOW, size_bytes: 10 }).onConflict((oc) => oc.doNothing()).execute();
  if (opts.facts) {
    const facts = { sha256: hash, size: 10, format: 'other', magic: 'x', elf: null, goBuildInfo: null, packer: { upx: false, entropy: 1, maxSectionEntropy: 1 }, rustCrates: [], notableStrings: [], yara: [], tlsh: null, incomplete: [] };
    await t.app.binaries.saveFacts(hash, facts as never, 'v1', NOW);
  }
}

/** Two live hosts (real sensors and snapshots), whose evaluations are then replaced by the given triage documents. */
async function startHosts(t: TestApp): Promise<void> {
  await t.app.inventory.save(fixtureInventory(), NOW);
  const hello = { protocolVersion: 1, sensorVersion: '0.1.0', hostname: 'lab', bootId: 'b', capabilities: ['proc', 'artifact'] };
  for (const [i, server] of [SERVER_A, SERVER_B].entries()) {
    const enrollment = await t.app.sensors.createEnrollment(server, 'test', NOW);
    const enrolled = await post(`${t.url}/api/sensor/enroll`, { token: enrollment.token, hostname: `lab-${i}`, bootId: 'b', sensorVersion: '0.1.0' });
    const res = await post(`${t.url}/api/sensor/report`, { runId: `44444444-4444-4444-8444-44444444444${i}`, seq: 1, hello, dropped: 0, snapshot: fixtureSnapshot(FRPC) }, { authorization: `Bearer ${enrolled.body.credential as string}` });
    expect(res.status).toBe(200);
  }
  await t.app.idle();
}

async function setEvaluation(t: TestApp, server: string, triage: HostTriageEntry[] | undefined): Promise<void> {
  const evaluation: HostEvaluation = {
    counts: { workloads: 1, processes: 1, findings: { definite: 0, strong: 0, weak: 0 } }, undecidedKeys: (triage ?? []).map((e) => e.key), ...(triage ? { triage } : {}),
  };
  await t.app.db.updateTable('host_snapshots').set({ evaluation: json(evaluation) }).where('server_id', '=', server).execute();
}

const image = (hash: string) => ({ sha256: hash, category: 'benign', family: null, by: 'image' as const, producer: 'img', explainsProcess: false, note: '', at: NOW.toISOString() });

describe.skipIf(!TEST_DATABASE_URL)('needed / awaiting / auto with the model off', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let t: TestApp;
  beforeAll(async () => {
    db = await createTestDatabase('triage_off');
    t = await startTestApp(db.url);
    await startHosts(t);
    for (const hash of [S1, S2, S3, S4, S5, S6, S7]) await addBinary(t, hash);
    await t.app.verdicts.add(image(S1));
    await t.app.verdicts.add(image(S6));
    await t.app.investigations.enqueue(S3, 'root');
    const alice = `nyabase:${CONTAINER_ALICE}`;
    await setEvaluation(t, SERVER_A, [
      entry(S1, 'flagged', {
        claim: { category: 'benign', family: null, source: 'verdict', confidence: null }, profile: 'default:identity', clues: ['平台镜像中的程序'], flaggedWorkloads: [alice],
        flags: [{ kind: 'packed', workload: null, pid: null, detail: '代码段熵 7.8' }, { kind: 'exposed_listener', workload: alice, pid: 7, detail: '监听 0.0.0.0:8790' }],
      }),
      entry(S2, 'unclaimed', { clues: ['出站 443 ×3（2 个对端）'] }),
      entry(S3, 'unclaimed'),
      entry(S4, 'auto', { clues: ['仅回环，无对外网络'] }),
      entry(S5, 'auto'),
      entry(S6, 'unclaimed'),
      entry(`${S4}@aaaaaaaaaaaa`, 'flagged', { flags: [{ kind: 'outbound_port', workload: alice, pid: 8, detail: '出站 7000' }], flaggedWorkloads: [alice] }),
      entry(`${S4}@bbbbbbbbbbbb`, 'auto'),
      entry('nohash:0123456789abcdef', 'unclaimed'),
    ]);
    await setEvaluation(t, SERVER_B, [
      entry(S5, 'flagged', { flags: [{ kind: 'inbound_other_user', workload: `nyabase:${CONTAINER_BOB}`, pid: 9, detail: '来自 alice 的容器的连接' }], flaggedWorkloads: [`nyabase:${CONTAINER_BOB}`] }),
      entry(`${S4}@aaaaaaaaaaaa`, 'auto'),
    ]);
  });
  afterAll(async () => {
    await t?.stop();
    await db?.drop();
  });

  it('one definition: flagged anywhere wins, unclaimed is needed unless the model is coming, a stale unclaimed with a verdict is none', async () => {
    expect(await listShas(t, { triage: 'needed' })).toEqual([S1, S2, S5].sort());
    expect(await listShas(t, { triage: 'awaiting' })).toEqual([S3]);
    expect(await listShas(t, { triage: 'auto' })).toEqual([S4]);
    const status = async (hash: string) => (await ask<InspectionBinaryDto>(t, 'GET', `/binaries/${hash}`)).body.triage.status;
    expect(await status(S6)).toBeNull();
    expect(await status(S7)).toBeNull();
    expect(await status(S1)).toBe('needed');
  });

  it('the overview counts the same; the default undecided list is the needed ones without a verdict', async () => {
    const { counts } = (await ask<InspectionOverviewDto>(t, 'GET', '/overview')).body;
    expect(counts.triage).toEqual({ needed: 3, awaiting: 1, auto: 1, neededScripts: 2, awaitingScripts: 0, autoScripts: 1 });
    expect(counts.undecidedBinaries).toBe(3);
    expect(counts.undecidedOtherGroups).toBe(2);
    // S1 has an image verdict but behaves badly: needed (above), but `state=undecided` means "no verdict", so it is not in that list.
    const needed = await listShas(t, { state: 'undecided' });
    expect(needed).toEqual([S2, S5].sort());
    const rest = await listShas(t, { state: 'undecided', running: 'false' });
    expect(rest).toEqual(expect.arrayContaining([S3, S4, S7]));
    for (const hash of [S1, S2, S5, S6]) expect(rest).not.toContain(hash);
    // The two halves make up the whole undecided list.
    expect([...needed, ...rest].sort()).toEqual(await listShas(t, { state: 'undecided', running: 'all' }));
    expect(await listShas(t, { state: 'decided' })).toEqual([S1, S6].sort());
    expect((await ask(t, 'GET', '/binaries', { triage: 'maybe' })).status).toBe(400);
  });

  it('merges flags over hosts and names the containers and owners', async () => {
    const s1 = (await ask<InspectionBinaryDetailDto>(t, 'GET', `/binaries/${S1}`)).body.triage;
    expect(s1.profile).toBe('default:identity');
    expect(s1.claim).toMatchObject({ category: 'benign', source: 'verdict' });
    expect(s1.clues).toEqual(['平台镜像中的程序']);
    expect(s1.flags.map((f) => [f.kind, f.workload?.name ?? null, f.workload?.ownerUsername ?? null])).toEqual([['packed', null, null], ['exposed_listener', 'alice-gpu1', 'alice']]);
    expect(s1.flaggedWorkloads.map((w) => w.name)).toEqual(['alice-gpu1']);
    // S5 is quiet on one host and flagged on the other: the flagged entry is shown.
    const s5 = (await ask<InspectionBinaryDto>(t, 'GET', `/binaries/${S5}`)).body.triage;
    expect(s5.status).toBe('needed');
    expect(s5.flags.map((f) => [f.kind, f.workload?.ownerUsername])).toEqual([['inbound_other_user', 'bob']]);
  });

  it('counts new binaries by their triage status in the statistics', async () => {
    const stats = (await ask<InspectionStatsDto>(t, 'GET', '/stats', { days: '1' })).body;
    expect(stats.undecidedNow).toBe(3);
    expect(stats.perDay[0]).toMatchObject({ newBinariesAuto: 1, newBinariesNeeded: 3 });
  });

  it('a stale unclaimed entry defers to the other hosts; an evaluation written before triage counts for nothing until the next snapshot', async () => {
    const status = async (hash: string) => (await ask<InspectionBinaryDto>(t, 'GET', `/binaries/${hash}`)).body.triage.status;
    // S6: unclaimed on A although an image verdict decides it (stale), auto on B.
    await setEvaluation(t, SERVER_B, [entry(S6, 'auto')]);
    expect(await status(S6)).toBe('auto');
    await t.app.db.updateTable('host_snapshots').set({ evaluation: json({ counts: { workloads: 1, processes: 1, findings: { definite: 0, strong: 0, weak: 0 } }, undecidedKeys: ['nohash:ffffffffffffffff', S5] }) }).where('server_id', '=', SERVER_B).execute();
    const { counts } = (await ask<InspectionOverviewDto>(t, 'GET', '/overview')).body;
    // A's two needed scripts only: B's keys wait for its next evaluation, for scripts and plain binaries alike (S5 was flagged only on B).
    expect(counts.triage.neededScripts).toBe(2);
    expect(await status(S5)).toBe('auto');
  });
});

describe.skipIf(!TEST_DATABASE_URL)('the model is coming: awaiting, confidence, flag episodes', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let t: TestApp;
  beforeAll(async () => {
    db = await createTestDatabase('triage_auto');
    t = await startTestApp(db.url, { model: true, autoInvestigate: true, chatClient: { chat: async () => { throw new Error('the model is never called here'); } } as unknown as ChatClient });
    await startHosts(t);
    for (const hash of [S1, S2, S3, S4]) await addBinary(t, hash, { facts: true });
    await setEvaluation(t, SERVER_A, [entry(S1, 'unclaimed'), entry(S2, 'unclaimed'), entry(S3, 'unclaimed'), entry(S4, 'unclaimed')]);
    await setEvaluation(t, SERVER_B, []);
  });
  afterAll(async () => {
    await t?.stop();
    await db?.drop();
  });

  it('an unclaimed binary is awaiting while the model has not looked, and needed once it has (suggestion, finished investigation) or failed for good', async () => {
    expect(await listShas(t, { triage: 'awaiting' })).toEqual([S1, S2, S3, S4].sort());
    // A suggestion below the threshold: the model looked and could not tell.
    await t.app.verdicts.add({ sha256: S1, category: 'devtools', family: null, by: 'model', producer: 'test-model', explainsProcess: false, note: 'maybe', confidence: 0.6, at: NOW.toISOString() });
    // A finished investigation that produced no suggestion ("unknown").
    await t.app.db.insertInto('investigations').values({ sha256: S2, model: 'test-model', state: 'done', requested_by: 'auto', finished_at: NOW }).execute();
    // Two real automatic failures.
    for (let i = 0; i < 2; i += 1) await t.app.db.insertInto('investigations').values({ sha256: S3, model: 'test-model', state: 'failed', requested_by: 'auto', finished_at: NOW, trace: json({ error: 'bad answer' }) }).execute();
    // A transient failure does not count.
    await t.app.db.insertInto('investigations').values({ sha256: S4, model: 'test-model', state: 'failed', requested_by: 'auto', finished_at: NOW, trace: json({ transient: true }) }).execute();
    expect(await listShas(t, { triage: 'needed' })).toEqual([S1, S2, S3].sort());
    expect(await listShas(t, { triage: 'awaiting' })).toEqual([S4]);
    const { counts } = (await ask<InspectionOverviewDto>(t, 'GET', '/overview')).body;
    expect(counts.triage).toMatchObject({ needed: 3, awaiting: 1 });
  });

  it('stores the confidence of a suggestion and shows it', async () => {
    expect((await t.app.verdicts.effective([S1])).get(S1)?.confidence).toBe(0.6);
    expect((await t.app.verdicts.latestBy(S1, 'model'))?.confidence).toBe(0.6);
    expect((await ask<InspectionBinaryDto>(t, 'GET', `/binaries/${S1}`)).body.suggestion?.confidence).toBe(0.6);
    await expect(t.app.db.updateTable('verdicts').set({ confidence: 1.5 }).where('sha256', '=', S1).execute()).rejects.toThrow();
    await t.app.verdicts.add({ ...image(S2), confidence: null });
    expect((await t.app.verdicts.latestBy(S2, 'image'))?.confidence).toBeNull();
  });

  it('a flagged binary is investigated once per flag episode', async () => {
    const hash = sha(0xc1);
    const flaggedEval = [entry(hash, 'flagged', { flags: [{ kind: 'exposed_listener', workload: `nyabase:${CONTAINER_ALICE}`, pid: 1, detail: '监听 0.0.0.0:80' }], flaggedWorkloads: [`nyabase:${CONTAINER_ALICE}`] })];
    const triage = new TriageStore(t.app.db);
    const at = (minutes: number): Date => new Date(NOW.getTime() + minutes * 60_000);
    const episode = async (): Promise<Date | null> => (await t.app.binaries.get(hash))?.flagged_since ?? null;
    await addBinary(t, hash, { facts: true });
    // Not flagged yet: not a candidate.
    expect(await t.app.investigations.flaggedCandidates([hash], at(0))).toEqual([]);

    await setEvaluation(t, SERVER_B, flaggedEval);
    await triage.updateFlagEpisodes([hash], at(1));
    expect(await episode()).toEqual(at(1));
    await triage.updateFlagEpisodes([hash], at(2));
    expect(await episode()).toEqual(at(1));
    expect(await t.app.investigations.flaggedCandidates([hash], at(3))).toEqual([hash]);

    // The service queues it with reason `flagged`; unclaimed groups still get `undecided`.
    const queued: string[] = [];
    const auto = new AutoInvestigator({ investigations: t.app.investigations, model: 'test-model', log: () => undefined, onQueued: () => void queued.push('q') });
    const groups = [
      { key: hash, sha256: hash, interpreter: false, noHash: false, triage: { status: 'flagged' } },
      { key: `${hash}@abc`, sha256: hash, interpreter: true, noHash: false, triage: { status: 'flagged' } },
      { key: S4, sha256: S4, interpreter: false, noHash: false, triage: { status: 'auto' } },
    ];
    expect(await auto.consider(groups as never)).toBe(1);
    const claimed = await t.app.investigations.claim('test-model');
    expect(claimed).toMatchObject({ sha256: hash, requestedBy: 'auto', reason: 'flagged' });
    // While it runs it is not queued again, and a claim-time re-check still wants it.
    expect(await t.app.investigations.flaggedCandidates([hash], at(4))).toEqual([]);
    expect(await t.app.investigations.flaggedCandidates([hash], at(4), true)).toEqual([hash]);
    // A transient failure does not use the episode up...
    await t.app.investigations.finish(claimed!.id, 'failed', null, { transient: true }, at(5));
    expect(await t.app.investigations.flaggedCandidates([hash], at(6))).toEqual([hash]);
    // ...a finished one does.
    expect(await t.app.investigations.enqueue(hash, 'auto', 'flagged')).toBe(true);
    const second = await t.app.investigations.claim('test-model');
    await t.app.investigations.finish(second!.id, 'done', { category: 'devtools' }, {}, at(7));
    expect(await t.app.investigations.flaggedCandidates([hash], at(8))).toEqual([]);
    expect(await auto.consider(groups as never)).toBe(0);

    // The flag goes away (no live evaluation flags it): the episode ends. Flagged again later: a new episode, investigated again.
    await setEvaluation(t, SERVER_B, []);
    await triage.updateFlagEpisodes([], at(9));
    expect(await episode()).toBeNull();
    await setEvaluation(t, SERVER_B, flaggedEval);
    await triage.updateFlagEpisodes([hash], at(10));
    expect(await t.app.investigations.flaggedCandidates([hash], at(11))).toEqual([hash]);
    // Another host still flagging it keeps the episode alive.
    await setEvaluation(t, SERVER_A, flaggedEval);
    await setEvaluation(t, SERVER_B, []);
    await triage.updateFlagEpisodes([], at(12));
    expect(await episode()).toEqual(at(10));
    // Promoting SERVER_A's next window (while its new evaluation is pending) must not blank its stored evaluation
    // or allow SERVER_B's evaluation to end the episode and re-trigger another model investigation.
    await t.app.db.updateTable('host_snapshots').set({
      pending_window: json(fixtureSnapshot(Buffer.from('promote-window'), at(12).toISOString())),
      pending_since: at(12),
      pending_samples: 1,
      evaluated_at: at(11),
    }).where('server_id', '=', SERVER_A).execute();
    expect(await t.app.sensors.promotePending(SERVER_A)).toBe(true);
    await triage.updateFlagEpisodes([], at(13));
    expect(await episode()).toEqual(at(10));
    // A human verdict means a person already looked.
    await t.app.verdicts.add({ sha256: hash, category: 'benign', family: null, by: 'human', producer: 'root', explainsProcess: false, note: '', at: at(13).toISOString() });
    expect(await t.app.investigations.flaggedCandidates([hash], at(14))).toEqual([]);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('real evaluations', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let t: TestApp;
  beforeAll(async () => {
    db = await createTestDatabase('triage_real');
    t = await startTestApp(db.url);
    await startHosts(t);
  });
  afterAll(async () => {
    await t?.stop();
    await db?.drop();
  });

  it('stores one triage entry per undecided group and the binaries list agrees with it', async () => {
    const row = await t.app.db.selectFrom('host_snapshots').select('evaluation').where('server_id', '=', SERVER_A).executeTakeFirstOrThrow();
    const evaluation = row.evaluation as unknown as HostEvaluation;
    expect(evaluation.triage?.map((e) => e.key)).toEqual(evaluation.undecidedKeys);
    expect(evaluation.triage?.length).toBeGreaterThan(0);
    for (const e of evaluation.triage ?? []) expect(['auto', 'unclaimed', 'flagged']).toContain(e.status);
    const plain = (evaluation.triage ?? []).filter((e) => /^[0-9a-f]{64}$/.test(e.key));
    const { counts } = (await ask<InspectionOverviewDto>(t, 'GET', '/overview')).body;
    expect(counts.triage.needed + counts.triage.awaiting + counts.triage.auto).toBeLessThanOrEqual(plain.length);
    expect(counts.undecidedBinaries).toBe(counts.triage.needed);
    expect((await listShas(t, { triage: 'needed' })).length).toBe(counts.triage.needed);
    expect(await listShas(t, { state: 'undecided' })).toEqual(await listShas(t, { triage: 'needed', state: 'undecided' }));
  });

  it('the evaluation precedes the flag episode bookkeeping: a flagged plain group starts one', async () => {
    const flagged = (await t.app.db.selectFrom('binaries').select('sha256').where('flagged_since', 'is not', null).execute()).map((r) => r.sha256);
    const row = await t.app.db.selectFrom('host_snapshots').select('evaluation').where('server_id', '=', SERVER_A).executeTakeFirstOrThrow();
    const live = ((row.evaluation as unknown as HostEvaluation).triage ?? []).filter((e) => e.status === 'flagged' && /^[0-9a-f]{64}$/.test(e.key)).map((e) => e.key);
    for (const key of live) expect(flagged).toContain(key);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('migration 000004', () => {
  it('backfills the confidence of model suggestions from their notes and nothing else', async () => {
    const database = await createTestDatabase('triage_migrate');
    const pool = createPool(database.url);
    try {
      const before = mkdtempSync(join(tmpdir(), 'inspector-migrations-'));
      mkdirSync(before, { recursive: true });
      for (const file of readdirSync(defaultMigrationsDir()).filter((name) => !name.startsWith('000004_') && !name.startsWith('000005_'))) cpSync(join(defaultMigrationsDir(), file), join(before, file));
      expect((await runMigrations(pool, before)).map((m) => m.version)).toEqual(['000001', '000002', '000003']);
      const insert = async (n: number, by: string, note: string): Promise<void> => {
        await pool.query(`INSERT INTO verdicts (sha256, category, by, producer, explains_process, note, at) VALUES ($1, 'tunnel', $2, 'p', false, $3, now())`, [sha(n), by, note]);
      };
      await insert(1, 'model', 'looks like frp (confidence 0.9)');
      await insert(2, 'model', 'x (confidence 1)');
      await insert(3, 'model', 'x (confidence 0.75) [family claimed: foo]');
      await insert(4, 'model', 'no number here');
      await insert(5, 'human', 'a person wrote (confidence 0.5)');
      await insert(6, 'model', 'x (confidence 1.5)');
      await insert(7, 'model', 'a (confidence 0.2) in the middle (confidence 0.8)');
      expect((await runMigrations(pool)).map((m) => m.version)).toEqual(['000004', '000005']);
      const rows = await pool.query<{ sha256: string; confidence: number | null }>('SELECT sha256, confidence FROM verdicts ORDER BY sha256');
      expect(rows.rows.map((r) => r.confidence)).toEqual([0.9, 1, 0.75, null, null, null, 0.8]);
      const reasons = await pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE (table_name, column_name) IN (('investigations', 'reason'), ('binaries', 'flagged_since'))`);
      expect(reasons.rows).toHaveLength(2);
      await expect(pool.query(`INSERT INTO investigations (sha256, state, requested_by, reason) VALUES ($1, 'queued', 'x', 'whatever')`, [sha(9)])).rejects.toThrow();
    } finally {
      await pool.end();
      await database.drop();
    }
  });
});

void sha256;
