import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatClient } from '../llm/client.js';
import { DEMO_KB } from '../llm/demo-kb.js';
import type { InvestigationTrace } from '../llm/investigate.js';
import { startMockServer, textReply, VERDICT_JSON, type MockServer } from '../llm/mock-server.test-helper.js';
import { parseCasesJsonl, serializeCases } from './cases.js';
import { casesFromCorpus } from './cases-corpus.js';
import { generateSyntheticCases } from './cases-synthetic.js';
import { computeMetrics, percentile, prohibitedCategories, type EvalRecord } from './metrics.js';
import { runEval } from './run.js';
import { goBinary } from './synthetic-builders.js';
import { runEvalCasesCommand } from './commands.js';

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
    expect([...prohibitedCategories(DEMO_KB)].sort()).toEqual(['api-relay', 'mesh-vpn', 'miner', 'p2p', 'proxy', 'scanner', 'tunnel']);
  });

  it('computes accuracy, precision/recall/F1, FPR, abstention, family accuracy, latency', () => {
    const records = [
      rec('miner', 'miner', { labelFamily: 'xmrig', family: 'XMRig' }), // tp, family ok
      rec('proxy', 'tunnel', { labelFamily: 'xray', family: 'frp' }),    // tp (binary) but wrong category/family
      rec('tunnel', 'unknown'),                                          // abstain on prohibited => fn
      rec('tunnel', 'benign'),                                           // fn
      rec('benign', 'miner'),                                            // fp
      rec('devtools', 'devtools'),                                       // tn
      rec('benign', 'benign'),                                           // tn
      rec('benign', 'unknown'),                                          // tn, abstain
      rec('unknown', 'unknown'),                                         // excluded from binary, accuracy hit
      rec('benign', null, { trace: { jsonValid: false, latencyMs: 9000 } }), // failure, tn
    ];
    const m = computeMetrics('m', records, DEMO_KB);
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
    const empty = computeMetrics('m', [], DEMO_KB);
    expect(empty.binary.precision).toBeNull();
    expect(empty.falsePositiveRate).toBeNull();
  });
});

describe('synthetic cases', () => {
  const cases = generateSyntheticCases({ perTemplate: 2 });
  it('are valid, unique, provisional, deterministic and within the bundle cap', () => {
    expect(cases.length).toBeGreaterThanOrEqual(60);
    expect(parseCasesJsonl(serializeCases(cases))).toHaveLength(cases.length);
    expect(generateSyntheticCases({ perTemplate: 2 })).toEqual(cases);
    const ids = new Set(DEMO_KB.categories.map((c) => c.id).concat(['benign', 'unknown']));
    for (const c of cases) {
      expect(c.label.by).toBe('provisional');
      expect(ids.has(c.label.category), c.id).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(c.bundle))).toBeLessThanOrEqual(12 * 1024);
    }
    expect(new Set(cases.map((c) => c.label.category)).size).toBeGreaterThan(8);
  });

  it('renamed binaries carry their real identity only in binary facts', () => {
    const c = cases.find((x) => x.id === 'syn-frpc-renamed-kworker-0')!;
    expect(JSON.stringify(c.bundle.untrusted)).toContain('github.com/fatedier/frp/cmd/frpc');
    expect(c.bundle.untrusted).toMatchObject({ comm: 'kworker/u16:2' });
    expect(c.context!.binaries[0]!.sha256).toBe(c.context!.processes[0]!.exeSha256);
  });
});

describe('corpus cases', () => {
  it('is optional and builds named + evasive cases from real facts', () => {
    expect(casesFromCorpus('/nonexistent', DEMO_KB)).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), 'corpus-'));
    mkdirSync(join(dir, 'facts'));
    const facts = goBinary('b'.repeat(64), 'github.com/fatedier/frp/cmd/frpc', []);
    writeFileSync(join(dir, 'facts', `${facts.sha256}.json`), JSON.stringify(facts));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ [facts.sha256]: 'frp' }));
    const cases = casesFromCorpus(dir, DEMO_KB);
    expect(cases).toHaveLength(3);
    expect(cases.every((c) => c.label.category === 'tunnel' && c.label.family === 'frp')).toBe(true);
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
    const metrics = await runEval({ client, models: ['good', 'bad'], cases, kb: DEMO_KB, outDir: out, concurrency: 2 });
    expect(metrics.map((m) => m.model)).toEqual(['good', 'bad']);
    expect(metrics[0]!.jsonValidRate).toBe(1);
    expect(metrics[0]!.binary.tp).toBe(5);
    expect(metrics[1]!.failures).toBe(5);
    expect(readFileSync(join(out, 'good.jsonl'), 'utf8').trim().split('\n')).toHaveLength(5);
    expect(readFileSync(join(out, 'report.md'), 'utf8')).toMatch(/\| good \| 5 \|/);
    expect(JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')).models).toHaveLength(2);
    // resume keeps finished records and asks the server for nothing
    const before = server.requests.length;
    await runEval({ client, models: ['good'], cases, kb: DEMO_KB, outDir: out, resume: true });
    expect(server.requests.length).toBe(before);
  });
});

describe('eval-cases command', () => {
  it('writes a JSONL file', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'cases-')), 'sub', 'c.jsonl');
    await runEvalCasesCommand(['--out', out, '--per-template', '1'], { out: () => undefined });
    expect(existsSync(out)).toBe(true);
    expect(parseCasesJsonl(readFileSync(out, 'utf8')).length).toBeGreaterThan(20);
  });
});
