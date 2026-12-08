import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { zInspectionSnapshot } from '@nyabase/common';
import { loadFactsDir } from '../analyzers/binary-facts.js';
import { NyabaseAttribution, loadInventory } from '../attribution/nyabase.js';
import { defaultKbDir } from '../kb/default-dir.js';
import { loadKb } from '../kb/load.js';
import { groupCase } from '../llm/bundle.js';
import { ChatClient } from '../llm/client.js';
import { runPipeline } from '../pipeline/run.js';
import { FIXTURE_KB } from '../llm/fixture-kb.test-helper.js';
import type { InvestigationTrace } from '../llm/investigate.js';
import { startMockServer, textReply, VERDICT_JSON, type MockServer } from '../llm/mock-server.test-helper.js';
import { parseCasesJsonl, serializeCases } from './cases.js';
import { casesFromCorpus } from './cases-corpus.js';
import { casesFromReport } from './cases-pilot.js';
import { generateSyntheticCases } from './cases-synthetic.js';
import { computeMetrics, percentile, prohibitedCategories, type EvalRecord } from './metrics.js';
import { runEval } from './run.js';
import { goBinary } from './synthetic-builders.js';


let server: MockServer | null = null;
afterEach(async () => { await server?.close(); server = null; });

function trace(over: Partial<InvestigationTrace> = {}): InvestigationTrace {
  return { model: 'm', outcome: 'verdict', toolCalls: [], requests: 1, promptTokens: 10, completionTokens: 5, reasoningTokens: 0, latencyMs: 1000, jsonValid: true, repaired: false, structured: true, errors: [], ...over };
}
function rec(label: string, predicted: string | null, extra: { family?: string | null; labelFamily?: string | null; trace?: Partial<InvestigationTrace> } = {}): EvalRecord {
  return {
    caseId: `${label}-${predicted}-${Math.random()}`, model: 'm', label: { category: label, family: extra.labelFamily ?? null, by: 'provisional' },
    verdict: predicted === null ? null : { category: predicted, family: extra.family ?? null, confidence: 1, rationale: '', basis: [], nextProbes: [] },
    trace: trace(extra.trace),
  };
}

describe('metrics', () => {
  it('prohibited = not allowed and not grey', () => {
    expect([...prohibitedCategories(FIXTURE_KB)].sort()).toEqual(['attack', 'mesh_vpn', 'mining', 'p2p', 'proxy_client', 'proxy_service', 'tor', 'tunnel']);
  });

  it('computes accuracy, precision/recall/F1, FPR, abstention, family accuracy, latency', () => {
    const records = [
      rec('mining', 'mining', { labelFamily: 'xmrig', family: 'XMRig' }), // tp, family ok
      rec('proxy_client', 'tunnel', { labelFamily: 'xray', family: 'frp' }),    // tp (binary) but wrong category/family
      rec('tunnel', 'unknown'),                                          // abstain on prohibited => fn
      rec('tunnel', 'benign'),                                           // fn
      rec('benign', 'mining'),                                            // fp
      rec('devtools', 'devtools'),                                       // tn
      rec('benign', 'benign'),                                           // tn
      rec('benign', 'unknown'),                                          // tn, abstain
      rec('unknown', 'unknown'),                                         // excluded from binary, accuracy hit
      rec('benign', null, { trace: { jsonValid: false, latencyMs: 9000 } }), // failure, tn
    ];
    const m = computeMetrics('m', records, FIXTURE_KB);
    expect(m.cases).toBe(10);
    expect(m.categoryAccuracy).toBeCloseTo(4 / 10); // miner, devtools, benign, unknown
    expect(m.binary).toMatchObject({ tp: 2, fp: 1, fn: 2, tn: 4 });
    expect(m.binary.precision).toBeCloseTo(2 / 3);
    expect(m.binary.recall).toBeCloseTo(2 / 4);
    expect(m.binary.f1).toBeCloseTo((2 * (2 / 3) * 0.5) / (2 / 3 + 0.5));
    expect(m.benignCases).toBe(5);
    expect(m.falsePositiveRate).toBeCloseTo(1 / 5);
    expect(m.abstentions).toBe(3);
    expect(m.abstainOnProhibited).toBe(1);
    expect(m.familyCases).toBe(2);
    expect(m.familyAccuracy).toBeCloseTo(1 / 2);
    expect(m.jsonValidRate).toBeCloseTo(9 / 10);
    expect(m.failures).toBe(1);
    expect(m.latencyP50Ms).toBe(1000);
    expect(m.latencyP95Ms).toBe(9000);
  });

  it('percentile uses nearest rank; empty input is safe', () => {
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([1, 2, 3, 4], 95)).toBe(4);
    expect(percentile([], 50)).toBe(0);
    const empty = computeMetrics('m', [], FIXTURE_KB);
    expect(empty.binary.precision).toBeNull();
    expect(empty.falsePositiveRate).toBeNull();
  });
});

const shipped = loadKb(defaultKbDir()).kb;

describe('synthetic cases', () => {
  const cases = generateSyntheticCases({ perTemplate: 2 });
  it('are valid, unique, provisional, deterministic and within the bundle cap', () => {
    expect(cases.length).toBeGreaterThanOrEqual(60);
    expect(parseCasesJsonl(serializeCases(cases))).toHaveLength(cases.length);
    expect(generateSyntheticCases({ perTemplate: 2 })).toEqual(cases);
    for (const c of cases) {
      expect(c.label.by).toBe('provisional');
      expect(Buffer.byteLength(JSON.stringify(c.bundle))).toBeLessThanOrEqual(12 * 1024);
      expect(c.bundle.subject).toMatchObject({ kind: 'binary' });
    }
    expect(new Set(cases.map((c) => c.label.category)).size).toBeGreaterThan(10);
  });

  it('every label exists in the shipped KB: category (or benign / unknown), family of that category', () => {
    const categories = new Set([...shipped.categories.map((c) => c.id), 'benign', 'unknown']);
    const families = new Map(shipped.families.map((f) => [f.id, f.category]));
    for (const c of cases) {
      expect(categories.has(c.label.category), `${c.id}: category ${c.label.category}`).toBe(true);
      if (c.label.family !== null) expect(families.get(c.label.family), `${c.id}: family ${c.label.family}`).toBe(c.label.category);
    }
    // the taxonomy is covered, not just the old demo subset
    const covered = new Set(cases.map((c) => c.label.category));
    for (const id of ['tracking', 'devtools', 'sources', 'ide_tunnel', 'sync_relay', 'mesh_vpn', 'tunnel', 'proxy_client', 'proxy_service', 'mining', 'attack', 'p2p', 'tor', 'benign', 'unknown']) {
      expect(covered.has(id), id).toBe(true);
    }
  });

  it('renamed binaries carry their real identity only in binary facts', () => {
    const c = cases.find((x) => x.id === 'syn-frpc-renamed-kworker-0')!;
    expect(JSON.stringify(c.bundle.untrusted)).toContain('github.com/fatedier/frp/cmd/frpc');
    expect((c.bundle.untrusted as { representatives: Array<{ comm: string }> }).representatives[0]).toMatchObject({ comm: 'kworker/u16:2' });
    expect(c.context!.binaries[0]!.sha256).toBe(c.context!.processes[0]!.exeSha256);
  });

  it('has evasion templates: allowed-looking names on prohibited binaries', () => {
    const byName = (name: string) => cases.find((x) => x.id === `syn-${name}-0`)!;
    expect(byName('frpc-as-pt_main_thread').label).toMatchObject({ category: 'tunnel', family: 'frp' });
    expect(byName('miner-as-python3-stratum443').label).toMatchObject({ category: 'mining' });
    expect(byName('tailscaled-as-dockerd').label).toMatchObject({ category: 'mesh_vpn', family: 'tailscale' });
    expect(byName('fake-systemd').label).toMatchObject({ category: 'mining' });
    expect(byName('tailscaled-as-dockerd').context!.netns[0]!.extraInterfaces).toEqual(['tailscale0']);
  });
});

describe('corpus cases', () => {
  it('is optional; maps corpus family names to KB ids and builds named + evasive cases', () => {
    expect(casesFromCorpus('/nonexistent', shipped).cases).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), 'corpus-'));
    mkdirSync(join(dir, 'facts'));
    const facts = goBinary('b'.repeat(64), 'github.com/metacubex/mihomo', []);
    writeFileSync(join(dir, 'facts', `${facts.sha256}.json`), JSON.stringify(facts));
    const miner = goBinary('c'.repeat(64), 'example.com/miner', []);
    writeFileSync(join(dir, 'facts', `${miner.sha256}.json`), JSON.stringify(miner));
    const pingtunnel = goBinary('e'.repeat(64), 'example.com/icmp-tunnel', []);
    const ripgrep = goBinary('f'.repeat(64), 'example.com/search', []);
    for (const b of [pingtunnel, ripgrep]) writeFileSync(join(dir, 'facts', `${b.sha256}.json`), JSON.stringify(b));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify([
      { family: 'mihomo', version: 'v1', assetUrl: 'https://example.invalid/x', file: 'mihomo', sha256: facts.sha256, size: 1 },
      { family: 'xmrig', version: 'v6', assetUrl: 'https://example.invalid/y', file: 'xmrig', sha256: miner.sha256, size: 1 },
      { family: 'no-such-family', version: 'v1', assetUrl: 'https://example.invalid/z', file: 'z', sha256: 'd'.repeat(64), size: 1 },
      { family: 'pingtunnel', file: 'pingtunnel', sha256: pingtunnel.sha256, category: 'tunnel' },
      { family: 'ripgrep', file: 'rg', sha256: ripgrep.sha256, category: 'benign' },
      { family: 'odd', file: 'odd', sha256: facts.sha256, category: 'no_such_category' },
    ]));
    const { cases, skipped } = casesFromCorpus(dir, shipped);
    expect(cases).toHaveLength(12);
    expect(skipped).toHaveLength(2);
    // Held-out tools the KB does not know keep their own category and no family.
    expect(cases.filter((c) => c.origin.includes('pingtunnel (not in KB)')).map((c) => c.label)).toEqual(Array(3).fill({ category: 'tunnel', family: null, by: 'provisional' }));
    expect(cases.filter((c) => c.origin.includes('ripgrep (not in KB)')).map((c) => c.label.category)).toEqual(['benign', 'benign', 'benign']);
    const clash = cases.filter((c) => c.id.startsWith('corpus-bbbbbbbb'));
    expect(clash.every((c) => c.label.category === 'proxy_client' && c.label.family === 'clash')).toBe(true);
    const comms = clash.map((c) => c.context!.processes[0]!.comm);
    expect(comms[0]).toBe('mihomo');
    expect(['pt_main_thread', 'python3', 'node']).toContain(comms[1]);
    expect(comms[2]).not.toBe('mihomo');
    expect(clash.every((c) => c.context!.processes[0]!.remotes.length === 0)).toBe(true);
    expect(cases.filter((c) => c.id.startsWith('corpus-cccccccc')).every((c) => c.context!.processes[0]!.remotes.length === 1)).toBe(true);
  });
});

describe('pilot cases', () => {
  const fx = join(__dirname, '../__fixtures__');
  const snapshot = zInspectionSnapshot.parse(JSON.parse(readFileSync(join(fx, 'snapshot-small.json'), 'utf8')));
  const loaded = loadKb(defaultKbDir());
  const { report } = runPipeline({
    snapshot, loaded, provider: new NyabaseAttribution(loadInventory(join(fx, 'inventory.json'))),
    binaryFacts: loadFactsDir(join(fx, 'facts')).facts, now: new Date('2026-12-08T01:00:00Z'),
  });

  it('are exactly the bundle investigate builds for the group', () => {
    const group = report.undecided[0]!;
    const labels = `${JSON.stringify({ key: group.key, category: 'benign', family: null, note: 'training script' })}\n`;
    const [c] = casesFromReport(report.undecided, labels, loaded.kb);
    expect(c!.label).toEqual({ category: 'benign', family: null, by: 'human' });
    expect(c!.bundle).toEqual(groupCase(group).bundle);
    expect(c!.context).toEqual(groupCase(group).context);
  });

  it('reject unknown keys, categories and families', () => {
    const key = report.undecided[0]!.key;
    expect(() => casesFromReport(report.undecided, `${JSON.stringify({ key: 'nope', category: 'benign' })}\n`, loaded.kb)).toThrow(/no undecided group/);
    expect(() => casesFromReport(report.undecided, `${JSON.stringify({ key, category: 'miner' })}\n`, loaded.kb)).toThrow(/unknown category/);
    expect(() => casesFromReport(report.undecided, `${JSON.stringify({ key, category: 'tunnel', family: 'xmrig' })}\n`, loaded.kb)).toThrow(/family xmrig/);
  });
});

describe('runEval', () => {
  it('runs every case on every model, writes per-model JSONL and reports', async () => {
    server = await startMockServer((req) => {
      const model = req.body.model as string;
      return textReply(model === 'good' ? VERDICT_JSON : 'garbage');
    });
    const client = new ChatClient({ baseUrl: server.baseUrl, apiKey: 'k', backoffMs: 1 });
    const cases = generateSyntheticCases({ perTemplate: 1, groups: ['prohibited'] }).slice(0, 5);
    const out = mkdtempSync(join(tmpdir(), 'eval-'));
    const metrics = await runEval({ client, models: ['good', 'bad'], cases, kb: FIXTURE_KB, outDir: out, concurrency: 2 });
    expect(metrics.map((m) => m.model)).toEqual(['good', 'bad']);
    expect(metrics[0]!.jsonValidRate).toBe(1);
    expect(metrics[0]!.binary.tp).toBe(5);
    expect(metrics[1]!.failures).toBe(5);
    expect(readFileSync(join(out, 'good.jsonl'), 'utf8').trim().split('\n')).toHaveLength(5);
    expect(readFileSync(join(out, 'report.md'), 'utf8')).toMatch(/\| good \| 5 \|/);
    expect(JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')).models).toHaveLength(2);
    // resume keeps finished records and asks the server for nothing
    const before = server.requests.length;
    await runEval({ client, models: ['good'], cases, kb: FIXTURE_KB, outDir: out, resume: true });
    expect(server.requests.length).toBe(before);
  });
});

