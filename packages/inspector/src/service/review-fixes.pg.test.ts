import { writeFileSync } from 'node:fs';
import { Role, type InspectionReanalyzeResponse } from '@nyabase/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvestigationStore } from '../store/misc.js';
import { AnalysisWorker, stagesLost } from './analysis-worker.js';
import { enforceArtifactCap } from './retention.js';
import { silentLog } from './log.js';
import {
  SERVER_A, TEST_DATABASE_URL, caller, createTestDatabase, fixtureInventory, fixtureSnapshot, gatewayRequest, makeTar, post, sha256, startTestApp, FakeAnalyzer, type TestApp,
} from './service.test-helper.js';

const admin = caller(Role.Admin, 'root');
const NOW = new Date('2026-12-08T01:00:00Z');
const FRPC = Buffer.from('frpc-for-review-fixes');
const FRPC_SHA = sha256(FRPC);
const HOUR = 3_600_000;

async function until(condition: () => boolean | Promise<boolean>, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function seed(t: TestApp, content: string, opts: { version?: string; artifact?: boolean; incomplete?: string[] } = {}): Promise<string> {
  const data = Buffer.from(content);
  const sha = sha256(data);
  await t.app.db.insertInto('binaries').values({ sha256: sha, first_seen_at: NOW, last_seen_at: NOW, size_bytes: data.length }).onConflict((oc) => oc.doNothing()).execute();
  if (opts.artifact !== false) {
    const tar = `${t.app.artifacts.tmpDir}/rf-${sha.slice(0, 8)}.tar`;
    writeFileSync(tar, makeTar([{ name: sha, data }]));
    await t.app.artifacts.ingestTar(tar, new Set([sha]), 1000);
    await t.app.binaries.storeArtifact(sha, data.length, NOW);
  }
  if (opts.version) {
    const facts = { sha256: sha, size: data.length, format: 'other', magic: 'x', elf: null, goBuildInfo: null, packer: { upx: false, entropy: 1, maxSectionEntropy: 1 }, rustCrates: [], notableStrings: [], yara: [], tlsh: null, incomplete: opts.incomplete ?? [] };
    await t.app.binaries.saveFacts(sha, facts as never, opts.version, NOW);
  }
  return sha;
}

describe.skipIf(!TEST_DATABASE_URL)('review fixes', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let t: TestApp;
  beforeAll(async () => {
    db = await createTestDatabase('review');
    t = await startTestApp(db.url);
    await until(() => t.app.analysis.analyzerVersion !== null);
  });
  afterAll(async () => {
    await t?.stop();
    await db?.drop();
  });

  it('1: an explicit re-analysis fetches and analyzes a decided binary that was never fetched', async () => {
    await t.app.inventory.save(fixtureInventory(), NOW);
    await t.app.verdicts.add({ sha256: FRPC_SHA, category: 'benign', family: null, by: 'human', producer: 'root', explainsProcess: true, note: '', at: NOW.toISOString() });
    const enrollment = await t.app.sensors.createEnrollment(SERVER_A, 'test', NOW);
    const credential = (await post(`${t.url}/api/sensor/enroll`, { token: enrollment.token, hostname: 'lab-1', bootId: 'b', sensorVersion: '0.1.0' })).body.credential as string;
    const hello = { protocolVersion: 1, sensorVersion: '0.1.0', hostname: 'lab-1', bootId: 'b', capabilities: ['proc', 'artifact'] };
    let seq = 0;
    const send = async (snapshot: unknown): Promise<{ requests: { id: string; items: { sha256: string }[] }[] }> => {
      seq += 1;
      return (await post(`${t.url}/api/sensor/report`, { runId: '55555555-5555-4555-8555-555555555555', seq, hello, dropped: 0, snapshot }, { authorization: `Bearer ${credential}` })).body as never;
    };
    await send(fixtureSnapshot(FRPC));
    await t.app.idle();
    expect(await t.app.binaries.get(FRPC_SHA)).toMatchObject({ facts_state: 'pending', artifact_size: null });
    const response = await t.app.admin.handle(gatewayRequest('POST', `/binaries/${FRPC_SHA}/reanalyze`, admin));
    expect(response).toMatchObject({ status: 202, body: { queued: true, mode: 'fetch' } as InspectionReanalyzeResponse });
    await t.app.idle();
    let request: { id: string; items: { sha256: string }[] } | undefined;
    for (let round = 1; round <= 6; round += 1) {
      request = (await send(fixtureSnapshot(FRPC, `2026-12-08T00:2${round}:00Z`))).requests[0];
      if (request?.items.some((i) => i.sha256 === FRPC_SHA)) break;
      await fetch(`${t.url}/api/sensor/artifacts/${request?.id}`, { method: 'PUT', headers: { authorization: `Bearer ${credential}` }, body: makeTar([]) });
      await t.app.idle();
    }
    expect(request?.items.map((i) => i.sha256)).toContain(FRPC_SHA);
    await fetch(`${t.url}/api/sensor/artifacts/${request?.id}`, { method: 'PUT', headers: { authorization: `Bearer ${credential}` }, body: makeTar([{ name: FRPC_SHA, data: FRPC }]) });
    await until(async () => (await t.app.binaries.get(FRPC_SHA))?.facts_state === 'analyzed');
    expect(await t.app.binaries.get(FRPC_SHA)).toMatchObject({ reanalyze_requested: false });
  });

  it('3 + 7: one open re-fetch per sha until the retry cutoff; a flagged failed binary stays unavailable and is retried', async () => {
    const analyzed = await seed(t, 'rf-evicted', { version: 'fake-1', artifact: false });
    await t.app.binaries.requestReanalysis(analyzed, true);
    const retry = 6 * HOUR;
    expect([...await t.app.binaries.needingArtifact([analyzed], NOW, retry)]).toEqual([analyzed]);
    await t.app.binaries.markFetchRequested([analyzed], NOW);
    expect([...await t.app.binaries.needingArtifact([analyzed], new Date(NOW.getTime() + 60_000), retry)]).toEqual([]);
    expect([...await t.app.binaries.needingArtifact([analyzed], new Date(NOW.getTime() + 7 * HOUR), retry)]).toEqual([analyzed]);

    const failed = await seed(t, 'rf-failed', { artifact: false });
    await t.app.binaries.artifactFailed(failed, 'unreadable', NOW, 'old');
    await t.app.binaries.requestReanalysis(failed, true);
    await t.app.binaries.fetchFailed([failed], 'sensor did not answer', NOW);
    expect(await t.app.binaries.get(failed)).toMatchObject({ facts_state: 'unavailable', analysis_failed: true, reanalyze_requested: true });
    expect([...await t.app.binaries.needingArtifact([failed], NOW, retry)]).toEqual([failed]);
    await t.app.binaries.fetchFailed([failed], 'x', NOW);
    await t.app.binaries.fetchFailed([failed], 'x', NOW);
    expect(await t.app.binaries.get(failed)).toMatchObject({ facts_state: 'unavailable', reanalyze_requested: false });
  });

  it('4 + 5: transient and quiet failures do not exclude a binary and are free under the hourly cap; real failures decay after a week', async () => {
    const store = new InvestigationStore(t.app.db);
    const sha = await seed(t, 'rf-auto', { version: 'v', artifact: false });
    const add = (state: 'done' | 'failed', requestedBy: string, finishedAt: Date, trace: unknown): Promise<unknown> =>
      t.app.db.insertInto('investigations').values({ sha256: sha, state, requested_by: requestedBy, model: 'm', trace: JSON.stringify(trace), finished_at: finishedAt }).execute();
    for (let i = 0; i < 5; i += 1) await add('failed', 'auto', NOW, { outcome: 'timeout', transient: true, promptTokens: 0, completionTokens: 0 });
    expect(await store.autoCandidates([sha], 'm', NOW)).toEqual([sha]);
    await add('failed', 'auto', NOW, { outcome: 'invalid', promptTokens: 100, completionTokens: 10 });
    await add('failed', 'auto', new Date(NOW.getTime() - 8 * 24 * HOUR), { outcome: 'invalid' });
    expect(await store.autoCandidates([sha], 'm', NOW)).toEqual([sha]);
    await add('failed', 'auto', new Date(NOW.getTime() - HOUR), { outcome: 'invalid' });
    expect(await store.autoCandidates([sha], 'm', NOW)).toEqual([]);
    // A week later the failures have aged out.
    expect(await store.autoCandidates([sha], 'm', new Date(NOW.getTime() + 8 * 24 * HOUR))).toEqual([sha]);

    // Cap: quiet and token-free transient rows are free; real ones and transient ones that spent tokens count.
    await t.app.db.deleteFrom('investigations').execute();
    await add('failed', 'auto', NOW, { error: 'not running', quiet: true });
    await add('failed', 'auto', NOW, { outcome: 'error', transient: true, promptTokens: 0, completionTokens: 0 });
    expect(await store.finishedSince(new Date(NOW.getTime() - HOUR))).toBe(0);
    await add('failed', 'auto', NOW, { outcome: 'timeout', transient: true, promptTokens: 500, completionTokens: 0 });
    await add('done', 'root', NOW, { outcome: 'verdict' });
    expect(await store.finishedSince(new Date(NOW.getTime() - HOUR))).toBe(2);
    // Stats: quiet rows are not "failed".
    const stats = (await t.app.admin.handle(gatewayRequest('GET', '/stats', admin, { days: '2' }))).body as { perDay: { investigationsFailed: { auto: number } }[] };
    expect(stats.perDay.reduce((n, d) => n + d.investigationsFailed.auto, 0)).toBe(2);
  });

  it('6: eviction takes binaries not due for re-analysis first', async () => {
    await t.app.db.deleteFrom('binaries').execute();
    const due = await seed(t, 'rf-due', { version: 'old-version' });
    const current = await seed(t, 'rf-current', { version: 'fake-1' });
    // `due` was seen less recently, so plain LRU would evict it first.
    await t.app.db.updateTable('binaries').set({ last_seen_at: new Date(NOW.getTime() - HOUR) }).where('sha256', '=', due).execute();
    const total = await t.app.binaries.artifactBytes();
    expect(await enforceArtifactCap(t.app.binaries, t.app.artifacts, total - 1, silentLog, 'fake-1')).toBe(1);
    expect(await t.app.artifacts.has(due)).toBe(true);
    expect(await t.app.artifacts.has(current)).toBe(false);
  });

  it('8: failure counters reset only when the analyzer version changes', async () => {
    await t.app.db.deleteFrom('binaries').execute();
    const sha = await seed(t, 'rf-counters', { version: 'old-version' });
    await t.app.binaries.batchFailed([sha], false, 'boom', NOW, 'fake-9');
    expect((await t.app.binaries.get(sha))?.analysis_batch_failures).toBe(1);
    await t.app.binaries.prepareReanalysis('fake-9');
    expect((await t.app.binaries.get(sha))?.analysis_batch_failures).toBe(1);
    await t.app.binaries.prepareReanalysis('fake-10');
    expect((await t.app.binaries.get(sha))?.analysis_batch_failures).toBe(0);
  });

  it('9: a re-analysis that is incomplete where the old facts were not keeps the old facts and is not retried', async () => {
    await t.app.db.deleteFrom('binaries').execute();
    const worse = await seed(t, 'rf-worse', { version: 'old-version' });
    const same = await seed(t, 'rf-same', { version: 'old-version', incomplete: ['strings'] });
    t.analyzer.incomplete.set(worse, ['yara']);
    t.analyzer.incomplete.set(same, ['strings']);
    t.analyzer.version = 'fake-20';
    await t.app.analysis.probeVersion();
    await t.app.analysis.idle();
    await t.app.idle();
    expect(await t.app.binaries.get(worse)).toMatchObject({ facts_state: 'analyzed', extractor_version: 'old-version', analysis_version_tried: 'fake-20', reanalyze_requested: false });
    expect(await t.app.binaries.get(same)).toMatchObject({ extractor_version: 'fake-20' });
    const batches = t.analyzer.batches.length;
    t.app.analysis.wake();
    await t.app.analysis.idle();
    expect(t.analyzer.batches.length).toBe(batches);
    expect(stagesLost({ incomplete: ['a'] }, { incomplete: ['a', 'b'] })).toEqual(['b']);
    expect(stagesLost(null, {})).toEqual([]);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('analyzer probe', () => {
  it('8: uses its own short timeout, retries on a timer while the version is unknown, and a recording failure keeps the batch results', async () => {
    const local = await createTestDatabase('probe');
    const t = await startTestApp(local.url);
    try {
      const analyzer = new FakeAnalyzer();
      let failures = 1;
      const run = analyzer.run.bind(analyzer);
      analyzer.run = async (items, options) => {
        if (items.length === 0 && failures-- > 0) throw new Error('docker is slow');
        return run(items, options);
      };
      const worker = new AnalysisWorker({ binaries: t.app.binaries, artifacts: t.app.artifacts, runner: analyzer, log: () => undefined, onFacts: () => undefined, probeRetryMs: 20 });
      await worker.probeVersion();
      expect(worker.analyzerVersion).toBeNull();
      await until(() => worker.analyzerVersion === 'fake-1');
      expect(analyzer.lastOptions?.timeoutMs).toBe(60_000);

      await worker.stop();
    } finally {
      await t.stop();
      await local.drop();
    }
  });

  it('8: a failure while recording a new analyzer version does not discard the finished batch', async () => {
    const local = await createTestDatabase('probe2');
    const t = await startTestApp(local.url);
    try {
      await until(() => t.app.analysis.analyzerVersion === 'fake-1');
      const original = t.app.binaries.prepareReanalysis.bind(t.app.binaries);
      let broken = true;
      t.app.binaries.prepareReanalysis = async (v) => {
        if (broken) throw new Error('database blip');
        return original(v);
      };
      t.analyzer.version = 'fake-2';
      const sha = await seed(t, 'probe-fresh');
      t.app.analysis.wake();
      await t.app.analysis.idle();
      expect(await t.app.binaries.get(sha)).toMatchObject({ facts_state: 'analyzed', extractor_version: 'fake-2' });
      expect(t.app.analysis.analyzerVersion).toBe('fake-1');
      broken = false;
    } finally {
      await t.stop();
      await local.drop();
    }
  });
});
