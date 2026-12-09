import { writeFileSync } from 'node:fs';
import { Role, type InspectionBinaryDto, type InspectionOverviewDto, type InspectionPage, type InspectionReanalyzeResponse, type InspectionStatsDto } from '@nyabase/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockServer, textReply, type MockServer } from '../llm/mock-server.test-helper.js';
import { InvestigationStore } from '../store/misc.js';
import {
  SERVER_A, TEST_DATABASE_URL, caller, createTestDatabase, fixtureInventory, fixtureSnapshot, gatewayRequest, makeTar, post, sha256, startTestApp, type TestApp,
} from './service.test-helper.js';

const admin = caller(Role.Admin, 'root');
const userAdmin = caller(Role.UserAdmin, 'ua');
const NOW = new Date('2026-12-08T01:00:00Z');
const FRPC = Buffer.from('frpc-for-iteration-2');
const FRPC_SHA = sha256(FRPC);
const MYSTERY = '5'.repeat(64);

async function until(condition: () => boolean | Promise<boolean>, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function ask<T = unknown>(t: TestApp, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, who = admin, query: Record<string, string> = {}, body: unknown = null): Promise<{ status: number; body: T }> {
  const response = await t.app.admin.handle(gatewayRequest(method, path, who, query, body));
  return { status: response.status, body: response.body as T };
}

/** A binary row with its executable on disk, as if a sensor had delivered it; `facts` gives it analyzed state under that analyzer version. */
async function seed(t: TestApp, content: string, opts: { version?: string; running?: boolean; artifact?: boolean; lastSeen?: Date } = {}): Promise<string> {
  const data = Buffer.from(content);
  const sha = sha256(data);
  const seen = opts.lastSeen ?? NOW;
  await t.app.db.insertInto('binaries').values({ sha256: sha, first_seen_at: seen, last_seen_at: seen, size_bytes: data.length }).onConflict((oc) => oc.doNothing()).execute();
  if (opts.running) await t.app.db.insertInto('binary_hosts').values({ sha256: sha, server_id: SERVER_A, process_count: 1, workload_count: 1, exe_paths: ['/x'] }).onConflict((oc) => oc.doNothing()).execute();
  if (opts.artifact !== false) {
    const tar = `${t.app.artifacts.tmpDir}/seed-${sha.slice(0, 8)}.tar`;
    writeFileSync(tar, makeTar([{ name: sha, data }]));
    await t.app.artifacts.ingestTar(tar, new Set([sha]), 1000);
    await t.app.binaries.storeArtifact(sha, data.length, NOW);
  }
  if (opts.version) {
    const facts = { sha256: sha, size: data.length, format: 'other', magic: 'x', elf: null, goBuildInfo: null, packer: { upx: false, entropy: 1, maxSectionEntropy: 1 }, rustCrates: [], notableStrings: [], yara: [], tlsh: null, incomplete: [] };
    await t.app.binaries.saveFacts(sha, facts as never, opts.version, NOW);
  }
  return sha;
}

describe.skipIf(!TEST_DATABASE_URL)('re-analysis when the analyzer changes', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let t: TestApp;
  beforeAll(async () => {
    db = await createTestDatabase('reanalysis');
    t = await startTestApp(db.url);
  });
  afterAll(async () => {
    await t?.stop();
    await db?.drop();
  });

  it('probes the version at startup without counting it as a batch', async () => {
    await until(() => t.app.analysis.analyzerVersion !== null);
    expect(t.analyzer.probes).toBe(1);
    expect(t.app.analysis.analyzerVersion).toBe('fake-1');
    expect(t.analyzer.batches).toEqual([]);
  });

  it('serves fresh binaries first, re-analyzes the rest in small batches, keeps old facts until replaced', async () => {
    const old = [];
    for (let i = 0; i < 10; i += 1) old.push(await seed(t, `old-${i}`, { version: 'old', lastSeen: new Date(NOW.getTime() - i * 1000) }));
    const fresh = await seed(t, 'fresh');
    t.analyzer.version = 'fake-2';
    await t.app.analysis.probeVersion();
    expect(t.app.analysis.analyzerVersion).toBe('fake-2');
    // The old facts are in use until the new ones are saved.
    expect((await t.app.binaries.factsFor(old)).size).toBe(10);
    t.app.analysis.wake();
    await t.app.analysis.idle();
    await t.app.idle();
    expect(t.analyzer.batches[0]?.map((i) => i.sha256)).toEqual([fresh]);
    expect(t.analyzer.batches.slice(1).map((b) => b.length)).toEqual([8, 2]);
    for (const sha of old) expect(await t.app.binaries.get(sha)).toMatchObject({ facts_state: 'analyzed', extractor_version: 'fake-2', analysis_version_tried: 'fake-2' });
    // Nothing left to do: a wake runs no batch.
    const batches = t.analyzer.batches.length;
    t.app.analysis.wake();
    await t.app.analysis.idle();
    expect(t.analyzer.batches.length).toBe(batches);
  });

  it('a failed re-analysis keeps the facts and is not repeated until the analyzer changes; a failed binary gets another chance and its flags reset', async () => {
    const broken = await seed(t, 'broken', { version: 'fake-2' });
    const failedBefore = await seed(t, 'failed-before');
    await t.app.binaries.artifactFailed(failedBefore, 'old extractor could not read it', NOW, 'fake-2');
    await t.app.db.updateTable('binaries').set({ analysis_solo_failures: 3 }).where('sha256', '=', failedBefore).execute();
    expect(await t.app.binaries.get(failedBefore)).toMatchObject({ facts_state: 'unavailable', analysis_failed: true });

    t.analyzer.failing.add(broken);
    t.analyzer.version = 'fake-3';
    await t.app.analysis.probeVersion();
    t.app.analysis.wake();
    await t.app.analysis.idle();
    await t.app.idle();
    const row = await t.app.binaries.get(broken);
    expect(row).toMatchObject({ facts_state: 'analyzed', extractor_version: 'fake-2', analysis_version_tried: 'fake-3' });
    expect((await t.app.binaries.factsFor([broken])).size).toBe(1);
    expect(await t.app.binaries.get(failedBefore)).toMatchObject({ facts_state: 'analyzed', extractor_version: 'fake-3', analysis_failed: false, analysis_solo_failures: 0 });
    const batches = t.analyzer.batches.length;
    t.app.analysis.wake();
    await t.app.analysis.idle();
    expect(t.analyzer.batches.length).toBe(batches);
    // The analyzer changes again: the one that failed is tried again.
    t.analyzer.failing.delete(broken);
    t.analyzer.version = 'fake-4';
    await t.app.analysis.probeVersion();
    t.app.analysis.wake();
    await t.app.analysis.idle();
    expect(await t.app.binaries.get(broken)).toMatchObject({ extractor_version: 'fake-4' });
  });

  it('does not queue binaries whose executable is gone', async () => {
    const gone = await seed(t, 'gone', { version: 'fake-4', artifact: false });
    t.analyzer.version = 'fake-5';
    await t.app.analysis.probeVersion();
    expect(await t.app.binaries.awaitingReanalysis('fake-5', 100)).not.toContainEqual(expect.objectContaining({ sha256: gone }));
  });

  it('POST /binaries/:sha/reanalyze: on disk queues it, nothing to analyze is 409, an evicted running binary is fetched again without losing its facts', async () => {
    t.analyzer.version = 'fake-5';
    await t.app.analysis.probeVersion();
    t.app.analysis.wake();
    await t.app.analysis.idle();
    const onDisk = await seed(t, 'on-disk', { version: 'fake-5' });
    expect((await ask(t, 'POST', `/binaries/${onDisk}/reanalyze`, userAdmin)).status).toBe(403);
    expect((await ask(t, 'POST', `/binaries/${'e'.repeat(64)}/reanalyze`)).status).toBe(404);
    const before = t.analyzer.batches.length;
    const queued = await ask<InspectionReanalyzeResponse>(t, 'POST', `/binaries/${onDisk}/reanalyze`);
    expect(queued).toEqual({ status: 202, body: { queued: true, mode: 'analysis' } });
    await until(() => t.analyzer.batches.length > before);
    await t.app.analysis.idle();
    expect(await t.app.binaries.get(onDisk)).toMatchObject({ reanalyze_requested: false, facts_state: 'analyzed' });
    expect((await t.app.db.selectFrom('admin_log').select('action').where('target', '=', onDisk).execute()).map((r) => r.action)).toContain('binary.reanalyze');

    const nowhere = await seed(t, 'nowhere', { version: 'fake-5', artifact: false });
    const none = await ask<{ code: string }>(t, 'POST', `/binaries/${nowhere}/reanalyze`);
    expect(none).toMatchObject({ status: 409, body: { code: 'REANALYZE_UNAVAILABLE' } });

    // Running on a live host but evicted: the sensor is asked for it again, the facts stay in use meanwhile.
    await t.app.inventory.save(fixtureInventory(), NOW);
    const enrollment = await t.app.sensors.createEnrollment(SERVER_A, 'test', NOW);
    const enrolled = await post(`${t.url}/api/sensor/enroll`, { token: enrollment.token, hostname: 'lab-1', bootId: 'b', sensorVersion: '0.1.0' });
    const credential = enrolled.body.credential as string;
    const hello = { protocolVersion: 1, sensorVersion: '0.1.0', hostname: 'lab-1', bootId: 'b', capabilities: ['proc', 'artifact'] };
    let seq = 0;
    const send = async (snapshot: unknown): Promise<{ requests: { id: string; items: { sha256: string }[] }[] }> => {
      seq += 1;
      return (await post(`${t.url}/api/sensor/report`, { runId: '22222222-2222-4222-8222-222222222222', seq, hello, dropped: 0, snapshot }, { authorization: `Bearer ${credential}` })).body as never;
    };
    await send(fixtureSnapshot(FRPC));
    await t.app.idle();
    let request = (await send(null)).requests[0] as { id: string; items: { sha256: string }[] };
    await fetch(`${t.url}/api/sensor/artifacts/${request.id}`, { method: 'PUT', headers: { authorization: `Bearer ${credential}` }, body: makeTar([{ name: FRPC_SHA, data: FRPC }]) });
    await t.app.idle();
    expect((await t.app.binaries.get(FRPC_SHA))?.facts_state).toBe('analyzed');
    await t.app.artifacts.remove(FRPC_SHA);
    await t.app.binaries.clearArtifact(FRPC_SHA);

    const fetchMode = await ask<InspectionReanalyzeResponse>(t, 'POST', `/binaries/${FRPC_SHA}/reanalyze`);
    expect(fetchMode).toEqual({ status: 202, body: { queued: true, mode: 'fetch' } });
    await t.app.idle();
    expect((await t.app.binaries.get(FRPC_SHA))?.facts_state).toBe('analyzed');
    // One request is outstanding per sensor: the other executables of the fixture are answered (not delivered) first.
    for (let round = 1; round <= 6; round += 1) {
      request = (await send(fixtureSnapshot(FRPC, `2026-12-08T00:1${round}:00Z`))).requests[0] as typeof request;
      if (request?.items.some((i) => i.sha256 === FRPC_SHA)) break;
      await fetch(`${t.url}/api/sensor/artifacts/${request.id}`, { method: 'PUT', headers: { authorization: `Bearer ${credential}` }, body: makeTar([]) });
      await t.app.idle();
    }
    expect(request.items.map((i) => i.sha256)).toContain(FRPC_SHA);
    expect((await t.app.binaries.get(FRPC_SHA))?.facts_state).toBe('analyzed');
    const batches = t.analyzer.batches.length;
    await fetch(`${t.url}/api/sensor/artifacts/${request.id}`, { method: 'PUT', headers: { authorization: `Bearer ${credential}` }, body: makeTar([{ name: FRPC_SHA, data: FRPC }]) });
    await until(() => t.analyzer.batches.length > batches);
    await t.app.analysis.idle();
    await t.app.idle();
    expect(await t.app.binaries.get(FRPC_SHA)).toMatchObject({ facts_state: 'analyzed', reanalyze_requested: false });
  });
});

describe.skipIf(!TEST_DATABASE_URL)('undecided counts, facts state and stats', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let t: TestApp;
  beforeAll(async () => {
    db = await createTestDatabase('counts');
    t = await startTestApp(db.url);
    await t.app.inventory.save(fixtureInventory(), NOW);
  });
  afterAll(async () => {
    await t?.stop();
    await db?.drop();
  });

  it('the overview counts exactly what the default undecided list shows: undecided groups on live hosts, not every running binary', async () => {
    // A real evaluation: the fixture's undecided binaries (MYSTERY among them) become "needs triage".
    const enrollment = await t.app.sensors.createEnrollment(SERVER_A, 'test', NOW);
    const enrolled = await post(`${t.url}/api/sensor/enroll`, { token: enrollment.token, hostname: 'lab-1', bootId: 'b', sensorVersion: '0.1.0' });
    const hello = { protocolVersion: 1, sensorVersion: '0.1.0', hostname: 'lab-1', bootId: 'b', capabilities: ['proc', 'artifact'] };
    await post(`${t.url}/api/sensor/report`, { runId: '44444444-4444-4444-8444-444444444444', seq: 1, hello, dropped: 0, snapshot: fixtureSnapshot(FRPC) }, { authorization: `Bearer ${enrolled.body.credential as string}` });
    await t.app.idle();
    // Running (in binary_hosts) but not an undecided group (an interpreter, or decided by a finding): never counted.
    const runningNotGrouped = await seed(t, 'running-not-grouped', { running: true, artifact: false });
    const runningDecided = await seed(t, 'running-decided', { running: true, artifact: false });
    const stale = await seed(t, 'stale', { artifact: false });
    await t.app.verdicts.add({ sha256: runningDecided, category: 'benign', family: null, by: 'image', producer: 'img', explainsProcess: true, note: '', at: NOW.toISOString() });
    await t.app.verdicts.add({ sha256: stale, category: 'tunnel', family: null, by: 'model', producer: 'm', explainsProcess: false, note: '', at: NOW.toISOString() });

    const listed = async (query: Record<string, string>): Promise<string[]> => {
      const out: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await ask<InspectionPage<InspectionBinaryDto>>(t, 'GET', '/binaries', admin, { limit: '2', ...query, ...(cursor ? { cursor } : {}) });
        expect(page.status).toBe(200);
        out.push(...page.body.items.map((b) => b.sha256));
        cursor = page.body.nextCursor ?? undefined;
      } while (cursor);
      return out;
    };
    const overview = (await ask<{ counts: InspectionOverviewDto['counts'] }>(t, 'GET', '/overview')).body.counts;
    const defaults = await listed({ state: 'undecided' });
    expect(defaults).toContain(MYSTERY);
    expect(defaults).not.toContain(runningNotGrouped);
    expect(defaults).not.toContain(runningDecided);
    expect(overview.undecidedBinaries).toBe(defaults.length);
    expect(typeof overview.undecidedOtherGroups).toBe('number');
    const others = await listed({ state: 'undecided', running: 'false' });
    expect(others).toEqual(expect.arrayContaining([runningNotGrouped, stale]));
    expect(others).not.toContain(MYSTERY);
    expect((await listed({ state: 'undecided', running: 'all' })).sort()).toEqual([...defaults, ...others].sort());
    expect(await listed({ state: 'decided' })).toEqual([runningDecided]);
    expect((await ask(t, 'GET', '/binaries', admin, { running: 'maybe' })).status).toBe(400);
    // The per-day statistic counts what needed triage at some point and is still undecided; "now" is the same number.
    const stats = (await ask<InspectionStatsDto>(t, 'GET', '/stats', userAdmin, { days: '1' })).body;
    expect(stats.undecidedNow).toBe(defaults.length);
    expect(stats.perDay[0]?.newBinariesUndecided).toBe(defaults.length);
    expect(stats.perDay[0]?.newBinaries).toBeGreaterThan(defaults.length);
  });

  it('shows a decided, never-fetched binary as not_needed instead of pending forever', async () => {
    const decided = await seed(t, 'decided-pending', { running: true, artifact: false });
    await t.app.verdicts.add({ sha256: decided, category: 'benign', family: null, by: 'human', producer: 'root', explainsProcess: true, note: '', at: NOW.toISOString() });
    const dto = (await ask<InspectionBinaryDto>(t, 'GET', `/binaries/${decided}`)).body;
    expect(dto.factsState).toBe('not_needed');
    expect((await t.app.binaries.get(decided))?.facts_state).toBe('pending');
    // Undecided ones and ones whose executable is stored stay pending.
    const undecided = await seed(t, 'undecided-pending', { running: true, artifact: false });
    expect((await ask<InspectionBinaryDto>(t, 'GET', `/binaries/${undecided}`)).body.factsState).toBe('pending');
    const stored = await seed(t, 'decided-stored', { running: true });
    await t.app.verdicts.add({ sha256: stored, category: 'benign', family: null, by: 'image', producer: 'img', explainsProcess: true, note: '', at: NOW.toISOString() });
    expect((await ask<InspectionBinaryDto>(t, 'GET', `/binaries/${stored}`)).body.factsState).toBe('pending');
  });

  it('GET /stats buckets by Asia/Shanghai day and compares the model with humans', async () => {
    const at = (iso: string): Date => new Date(iso);
    // 2026-12-08 01:00 +08 and 2026-12-07 23:59 +08.
    const a = await seed(t, 'stat-a', { artifact: false, lastSeen: at('2026-12-07T17:00:00Z') });
    const b = await seed(t, 'stat-b', { artifact: false, lastSeen: at('2026-12-07T15:59:59Z') });
    const c = await seed(t, 'stat-c', { artifact: false, lastSeen: at('2026-12-07T15:00:00Z') });
    // The other tests of this file seeded binaries on the same day.
    await t.app.db.deleteFrom('binaries').where('sha256', 'not in', [a, b, c]).execute();
    await t.app.db.updateTable('binaries').set({ first_seen_at: at('2026-12-07T17:00:00Z') }).where('sha256', '=', a).execute();
    await t.app.db.updateTable('binaries').set({ first_seen_at: at('2026-12-07T15:59:59Z') }).where('sha256', '=', b).execute();
    await t.app.db.updateTable('binaries').set({ first_seen_at: at('2026-12-07T15:00:00Z') }).where('sha256', '=', c).execute();
    const verdict = async (sha: string, category: string, by: 'human' | 'image' | 'model', created: string): Promise<void> => {
      await t.app.verdicts.add({ sha256: sha, category, family: null, by, producer: by, explainsProcess: false, note: '', at: created });
      await t.app.db.updateTable('verdicts').set({ created_at: at(created) }).where('sha256', '=', sha).where('by', '=', by).execute();
    };
    await verdict(a, 'tunnel', 'human', '2026-12-07T17:30:00Z');
    await verdict(a, 'tunnel', 'model', '2026-12-07T17:31:00Z');
    await verdict(b, 'benign', 'image', '2026-12-07T10:00:00Z');
    await verdict(c, 'benign', 'human', '2026-12-07T10:00:00Z');
    await verdict(c, 'tunnel', 'model', '2026-12-07T10:01:00Z');
    await t.app.db.insertInto('investigations').values([
      { sha256: a, state: 'done', requested_by: 'auto', created_at: at('2026-12-07T17:00:00Z'), finished_at: at('2026-12-07T17:05:00Z'), trace: JSON.stringify({ promptTokens: 1000, cachedTokens: 600, completionTokens: 50 }) },
      { sha256: b, state: 'failed', requested_by: 'auto', created_at: at('2026-12-07T17:00:00Z'), finished_at: at('2026-12-07T17:06:00Z'), trace: JSON.stringify({ promptTokens: 200, completionTokens: 5 }) },
      { sha256: c, state: 'done', requested_by: 'root', created_at: at('2026-12-07T10:00:00Z'), finished_at: at('2026-12-07T10:05:00Z') },
    ]).execute();
    await t.app.db.deleteFrom('findings').execute();
    const base = { server_id: SERVER_A, workload_id: 'nyabase:w', subject_kind: 'binary', subject_label: 'x', family: null, allowed: false, grey: false, eval_id: '00000000-0000-4000-8000-000000000001', kb_version: 'k', evidence: '[]' };
    await t.app.db.insertInto('findings').values([
      { ...base, subject_key: 'f1', category: 'tunnel', grade: 'definite', first_seen_at: at('2026-12-07T17:10:00Z'), last_seen_at: NOW },
      { ...base, subject_key: 'f2', category: 'tunnel', grade: 'weak', first_seen_at: at('2026-12-07T10:10:00Z'), last_seen_at: NOW },
      { ...base, subject_key: 'f3', category: 'devtools', grade: 'strong', allowed: true, first_seen_at: at('2026-12-07T10:10:00Z'), last_seen_at: NOW },
    ]).execute();

    expect((await ask(t, 'GET', '/stats', userAdmin, { days: '0' })).status).toBe(400);
    expect((await ask(t, 'GET', '/stats', userAdmin, { days: '61' })).status).toBe(400);
    expect((await ask(t, 'GET', '/stats', caller(Role.User))).status).toBe(403);
    const response = await ask<InspectionStatsDto>(t, 'GET', '/stats', userAdmin, { days: '3' });
    expect(response.status).toBe(200);
    const stats = response.body;
    expect(stats.days).toBe(3);
    expect(stats.perDay.map((d) => d.date)).toEqual(['2026-12-06', '2026-12-07', '2026-12-08']);
    const [d6, d7, d8] = stats.perDay;
    expect(d6).toMatchObject({ newBinaries: 0, humanVerdicts: 0 });
    expect(d7).toMatchObject({ newBinaries: 2, newBinariesDecidedByImage: 1, newBinariesDecidedByHuman: 1, newBinariesUndecided: 0, humanVerdicts: 1,
      investigationsDone: { auto: 0, manual: 1 }, newFindings: { definite: 0, strong: 0, weak: 1 } });
    expect(d8).toMatchObject({ newBinaries: 1, newBinariesDecidedByHuman: 1, newBinariesUndecided: 0, humanVerdicts: 1,
      investigationsDone: { auto: 1, manual: 0 }, investigationsFailed: { auto: 1, manual: 0 }, newFindings: { definite: 1, strong: 0, weak: 0 },
      modelTokens: { prompt: 1200, cached: 600, completion: 55, investigations: 2 } });
    expect(d7?.modelTokens).toEqual({ prompt: 0, cached: 0, completion: 0, investigations: 0 });
    // a: human tunnel = model tunnel; c: human benign vs model tunnel.
    expect(stats.modelAgreement).toEqual({ compared: 2, exactMatches: 1, exactRate: 0.5, allowedComparable: 2, allowedAgreements: 1, allowedRate: 0.5 });
    expect((await ask<InspectionStatsDto>(t, 'GET', '/stats', userAdmin)).body.days).toBe(14);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('automatic model investigation', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => {
    db = await createTestDatabase('auto');
  });
  afterAll(async () => {
    await db?.drop();
  });

  it('only qualifying binaries are candidates, and admin requests are claimed before automatic ones', async () => {
    const t = await startTestApp(db.url);
    try {
      const store = new InvestigationStore(t.app.db);
      const ok = await seed(t, 'auto-ok', { version: 'v', artifact: false });
      const unavailable = await seed(t, 'auto-unavailable', { artifact: false });
      await t.app.binaries.setState([unavailable], 'unavailable', NOW, 'x');
      const pending = await seed(t, 'auto-pending', { artifact: false });
      const fetching = await seed(t, 'auto-fetching', { artifact: false });
      await t.app.binaries.setState([fetching], 'fetching', NOW);
      const human = await seed(t, 'auto-human', { version: 'v', artifact: false });
      const suggested = await seed(t, 'auto-suggested', { version: 'v', artifact: false });
      const other = await seed(t, 'auto-other-model', { version: 'v', artifact: false });
      const done = await seed(t, 'auto-done', { version: 'v', artifact: false });
      const failedTwice = await seed(t, 'auto-failed-twice', { version: 'v', artifact: false });
      const failedOnce = await seed(t, 'auto-failed-once', { version: 'v', artifact: false });
      const quiet = await seed(t, 'auto-quiet', { version: 'v', artifact: false });
      const queued = await seed(t, 'auto-queued', { version: 'v', artifact: false });
      const add = (sha: string, by: 'human' | 'model', producer: string) => t.app.verdicts.add({ sha256: sha, category: 'tunnel', family: null, by, producer, explainsProcess: false, note: '', at: NOW.toISOString() });
      await add(human, 'human', 'root');
      await add(suggested, 'model', 'test-model');
      await add(other, 'model', 'another-model');
      const investigation = (sha: string, state: 'done' | 'failed', requestedBy: string, extra: { model?: string; trace?: string } = {}) => t.app.db.insertInto('investigations')
        .values({ sha256: sha, state, requested_by: requestedBy, model: extra.model ?? 'test-model', trace: extra.trace ?? null, finished_at: NOW }).execute();
      await investigation(done, 'done', 'root');
      await investigation(failedTwice, 'failed', 'auto');
      await investigation(failedTwice, 'failed', 'auto');
      await investigation(failedOnce, 'failed', 'auto');
      await investigation(failedOnce, 'failed', 'root');
      for (let i = 0; i < 4; i += 1) await investigation(quiet, 'failed', 'auto', { trace: JSON.stringify({ error: 'x', quiet: true }) });
      await store.enqueue(queued, 'auto');

      const candidates = await store.autoCandidates([ok, unavailable, pending, fetching, human, suggested, other, done, failedTwice, failedOnce, quiet, queued], 'test-model');
      expect(candidates.sort()).toEqual([ok, unavailable, other, failedOnce, quiet].sort());
      expect(await store.autoCandidates([], 'test-model')).toEqual([]);
      await investigation(quiet, 'failed', 'auto', { trace: JSON.stringify({ error: 'x', quiet: true }) });
      expect(await store.autoCandidates([quiet], 'test-model')).toEqual([]);

      // Admin requests first, then automatic ones, each oldest first.
      await t.app.db.deleteFrom('investigations').execute();
      await store.enqueue(ok, 'auto');
      await store.enqueue(unavailable, 'root');
      await store.enqueue(other, 'auto');
      await store.enqueue(failedOnce, 'ua');
      const order = [];
      for (let i = 0; i < 4; i += 1) order.push((await store.claim('m'))?.sha256);
      expect(order).toEqual([unavailable, failedOnce, ok, other]);
    } finally {
      await t.stop();
    }
  });

  it('queues an undecided binary after an evaluation, runs it as auto, and does not queue it again', async () => {
    const local = await createTestDatabase('auto2');
    const reply = JSON.stringify({ category: 'tunnel', family: 'frp', confidence: 0.9, rationale: 'looks like frp', basis: [], nextProbes: [], by: 'human', explainsProcess: true });
    const gateway: MockServer = await startMockServer(() => textReply(reply));
    const { ChatClient } = await import('../llm/client.js');
    const t = await startTestApp(local.url, { model: true, autoInvestigate: true, chatClient: new ChatClient({ baseUrl: gateway.baseUrl, apiKey: 'k', retries: 0 }) });
    try {
      await t.app.inventory.save(fixtureInventory(), NOW);
      const enrollment = await t.app.sensors.createEnrollment(SERVER_A, 'test', NOW);
      const enrolled = await post(`${t.url}/api/sensor/enroll`, { token: enrollment.token, hostname: 'lab-1', bootId: 'b', sensorVersion: '0.1.0' });
      const credential = enrolled.body.credential as string;
      const hello = { protocolVersion: 1, sensorVersion: '0.1.0', hostname: 'lab-1', bootId: 'b', capabilities: ['proc', 'artifact'] };
      let seq = 0;
      const send = async (snapshot: unknown): Promise<void> => {
        seq += 1;
        await post(`${t.url}/api/sensor/report`, { runId: '33333333-3333-4333-8333-333333333333', seq, hello, dropped: 0, snapshot }, { authorization: `Bearer ${credential}` });
      };
      await send(fixtureSnapshot(FRPC));
      await t.app.idle();
      // The facts have not settled (the executable was requested, not delivered): nothing is queued yet.
      expect(await t.app.db.selectFrom('investigations').select('id').execute()).toHaveLength(0);
      await t.app.binaries.setState([MYSTERY], 'unavailable', NOW, 'not delivered');
      await send(fixtureSnapshot(FRPC, '2026-12-08T00:01:00Z'));
      await t.app.idle();
      await until(async () => (await t.app.db.selectFrom('investigations').select('state').where('sha256', '=', MYSTERY).execute()).some((r) => r.state === 'done'));
      const rows = await t.app.db.selectFrom('investigations').selectAll().where('sha256', '=', MYSTERY).execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ requested_by: 'auto', state: 'done', model: 'test-model' });
      await t.app.idle();
      await send(fixtureSnapshot(FRPC, '2026-12-08T00:02:00Z'));
      await t.app.idle();
      expect(await t.app.db.selectFrom('investigations').select('id').where('sha256', '=', MYSTERY).execute()).toHaveLength(1);
    } finally {
      await t.stop();
      await gateway.close();
      await local.drop();
    }
  });

  it('is off unless model.autoInvestigate is set', async () => {
    const local = await createTestDatabase('auto3');
    const gateway: MockServer = await startMockServer(() => textReply('{}'));
    const { ChatClient } = await import('../llm/client.js');
    const t = await startTestApp(local.url, { model: true, chatClient: new ChatClient({ baseUrl: gateway.baseUrl, apiKey: 'k', retries: 0 }) });
    try {
      await t.app.inventory.save(fixtureInventory(), NOW);
      const sha = await seed(t, 'x-off', { version: 'v', artifact: false });
      await t.app.processor.evaluate(SERVER_A);
      expect(await t.app.db.selectFrom('investigations').select('id').where('sha256', '=', sha).execute()).toHaveLength(0);
      expect(await t.app.db.selectFrom('investigations').select('id').execute()).toHaveLength(0);
    } finally {
      await t.stop();
      await gateway.close();
      await local.drop();
    }
  });
});
