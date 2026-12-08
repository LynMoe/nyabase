import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateSyntheticCases } from '../eval/cases-synthetic.js';
import { contextForCase } from '../eval/cases.js';
import { MAX_BUNDLE_BYTES, buildProcessBundle, clip } from './bundle.js';
import { ChatClient } from './client.js';
import { DEMO_KB } from './demo-kb.js';
import { investigate, verdictToEvidence } from './investigate.js';
import { startMockServer, textReply, toolReply, VERDICT_JSON, type MockServer } from './mock-server.test-helper.js';
import { buildSystemPrompt } from './prompt.js';
import { checkRegexSafe, cidrContains, executeTool, MAX_TOOL_RESULT_BYTES, type InvestigationContext } from './tools.js';
import { makeProcess, Rng } from '../eval/synthetic-builders.js';

let server: MockServer | null = null;
afterEach(async () => { await server?.close(); server = null; });

const frpCase = generateSyntheticCases({ perTemplate: 1 }).find((c) => c.id === 'syn-frpc-renamed-kworker-0')!;

async function run(handler: Parameters<typeof startMockServer>[0], options: { maxToolCalls?: number } = {}) {
  server = await startMockServer(handler);
  const client = new ChatClient({ baseUrl: server.baseUrl, apiKey: 'k', backoffMs: 1 });
  return investigate({ client, model: 'm', kb: DEMO_KB, bundle: frpCase.bundle, context: contextForCase(frpCase, DEMO_KB), ...options });
}

describe('investigate', () => {
  it('runs tool calls then returns a validated verdict with trace', async () => {
    const pid = frpCase.context!.processes[0]!.pid;
    const result = await run((_r, i) => (i === 0
      ? toolReply([{ name: 'process_detail', args: { pid } }, { name: 'kb_search', args: { query: 'frp' } }])
      : textReply(VERDICT_JSON)));
    expect(result.verdict?.category).toBe('tunnel');
    expect(result.trace.outcome).toBe('verdict');
    expect(result.trace.toolCalls.map((t) => t.name)).toEqual(['process_detail', 'kb_search']);
    expect(result.trace.jsonValid).toBe(true);
    expect(result.trace.promptTokens).toBe(30);
    expect(result.trace.reasoningTokens).toBe(3);
    // the tool result went back to the model
    const second = server!.requests[1]!.body.messages as Array<{ role: string; content: string }>;
    expect(second.filter((m) => m.role === 'tool')).toHaveLength(2);
    // the first request carries tools, not response_format
    expect(server!.requests[0]!.body.tools).toBeDefined();
    expect(server!.requests[0]!.body.response_format).toBeUndefined();
  });

  it('caps tool calls and then demands a final answer without tools', async () => {
    const result = await run((req) => (req.body.tools ? toolReply([{ name: 'netns_detail', args: {} }]) : textReply(VERDICT_JSON)), { maxToolCalls: 2 });
    expect(result.trace.toolCalls).toHaveLength(2);
    expect(result.verdict).not.toBeNull();
    const last = server!.requests.at(-1)!.body;
    expect(last.tools).toBeUndefined();
    expect(last.response_format).toBeDefined();
  });

  it('repairs invalid JSON once', async () => {
    const result = await run((_r, i) => textReply(i === 0 ? 'I think it is frp' : VERDICT_JSON));
    expect(result.verdict?.family).toBe('frp');
    expect(result.trace.jsonValid).toBe(false);
    expect(result.trace.repaired).toBe(true);
  });

  it('gives a null verdict when the repair fails too, without throwing', async () => {
    const result = await run(() => textReply('{"category":"tunnel"}'));
    expect(result.verdict).toBeNull();
    expect(result.trace.outcome).toBe('invalid');
    expect(result.trace.requests).toBe(2);
  });

  it('reports request failures in the trace', async () => {
    const result = await run(() => ({ status: 400, body: 'bad' }));
    expect(result.verdict).toBeNull();
    expect(result.trace.outcome).toBe('error');
    expect(result.trace.errors[0]).toMatch(/400/);
  });

  it('survives unknown tools and bad arguments', async () => {
    const result = await run((_r, i) => (i === 0 ? toolReply([{ name: 'rm_rf', args: {} }, { name: 'binary_facts', args: {} }]) : textReply(VERDICT_JSON)));
    expect(result.trace.toolCalls.map((t) => t.error !== null)).toEqual([true, true]);
    expect(result.verdict).not.toBeNull();
  });
});

describe('verdictToEvidence', () => {
  const subject = { kind: 'process' as const, key: 'w/1@2' };
  const verdict = { category: 'tunnel', family: 'frp', confidence: 0.8, rationale: 'r', basis: [], nextProbes: [] };
  it('is weak, source model, stable id; benign/unknown/unknown categories give none', () => {
    const e = verdictToEvidence(verdict, subject, 'qwen', DEMO_KB, 't')!;
    expect(e).toMatchObject({ grade: 'weak', source: 'model', producer: 'qwen', category: 'tunnel' });
    expect(verdictToEvidence(verdict, subject, 'qwen', DEMO_KB, 'later')!.id).toBe(e.id);
    expect(verdictToEvidence({ ...verdict, category: 'benign' }, subject, 'q', DEMO_KB)).toBeNull();
    expect(verdictToEvidence({ ...verdict, category: 'unknown' }, subject, 'q', DEMO_KB)).toBeNull();
    expect(verdictToEvidence({ ...verdict, category: 'made-up' }, subject, 'q', DEMO_KB)).toBeNull();
  });
});

describe('prompt', () => {
  it('lists the taxonomy from the KB and the untrusted rule', () => {
    const p = buildSystemPrompt(DEMO_KB);
    expect(p).toContain('id: miner');
    expect(p).toContain('untrusted');
    expect(p).toContain('"unknown"');
  });
});

describe('bundle', () => {
  it('truncates untrusted strings and caps the whole bundle', () => {
    const r = new Rng(1);
    const huge = 'x'.repeat(5000);
    const p = makeProcess(r, {
      comm: huge, argv: Array.from({ length: 200 }, () => huge), libraries: Array.from({ length: 200 }, (_, i) => `/lib/${huge}${i}`),
    });
    const bundle = buildProcessBundle({ process: p });
    expect(Buffer.byteLength(JSON.stringify(bundle))).toBeLessThanOrEqual(MAX_BUNDLE_BYTES);
    expect((bundle.untrusted.comm as string).length).toBeLessThanOrEqual(301);
    expect(clip('a\u0000b')).toBe('a?b');
    expect(bundle.trusted.pid).toBe(p.pid);
  });
});

describe('tools', () => {
  const ctx = (artifactsDir?: string): InvestigationContext => ({ ...contextForCase(frpCase, DEMO_KB, artifactsDir) });
  const sha = frpCase.context!.binaries[0]!.sha256;

  it('kb_search, binary_facts, endpoint_lookup, netns_detail', async () => {
    const kb = JSON.parse((await executeTool(ctx(), 'kb_search', '{"query":"frp"}')).content);
    expect(kb.families[0].id).toBe('frp');
    const facts = JSON.parse((await executeTool(ctx(), 'binary_facts', JSON.stringify({ sha256: sha }))).content);
    expect(facts.goBuildInfo.path).toContain('fatedier/frp');
    expect(JSON.parse((await executeTool(ctx(), 'binary_facts', '{"sha256":"00"}')).content).found).toBe(false);
    const ep = JSON.parse((await executeTool(ctx(), 'endpoint_lookup', '{"address":"pool.supportxmr.com"}')).content);
    expect(ep.kbEndpoints[0].family).toBe('xmrig');
    const ep2 = JSON.parse((await executeTool(ctx(), 'endpoint_lookup', '{"address":"100.101.102.103"}')).content);
    expect(ep2.kbEndpoints[0].category).toBe('mesh-vpn');
    expect(JSON.parse((await executeTool(ctx(), 'netns_detail', '{}')).content).namespaces).toEqual([]);
  });

  it('binary_strings matches printable strings, caps matches, rejects bad patterns and traversal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'art-'));
    const sha256 = 'a'.repeat(64);
    const junk = Buffer.from([0, 1, 2, 255]);
    const body = Array.from({ length: 100 }, (_, i) => `stratum+tcp://pool${i}.example:3333`).join('\0');
    writeFileSync(join(dir, sha256), Buffer.concat([junk, Buffer.from(body), junk]));
    const found = JSON.parse((await executeTool(ctx(dir), 'binary_strings', JSON.stringify({ sha256, pattern: 'stratum\\+tcp' }))).content);
    expect(found.matches).toHaveLength(40);
    expect(found.capped).toBe(true);
    const none = JSON.parse((await executeTool(ctx(dir), 'binary_strings', JSON.stringify({ sha256, pattern: 'randomx' }))).content);
    expect(none.matches).toEqual([]);
    for (const pattern of ['(a+)+$', '(a|aa)*b', '(.*)*x', '(a)\\1', 'x'.repeat(300)]) {
      const out = await executeTool(ctx(dir), 'binary_strings', JSON.stringify({ sha256, pattern }));
      expect(out.error, pattern).not.toBeNull();
    }
    expect((await executeTool(ctx(dir), 'binary_strings', JSON.stringify({ sha256: '../../etc/passwd', pattern: 'x' }))).error).not.toBeNull();
    expect(JSON.parse((await executeTool(ctx(), 'binary_strings', JSON.stringify({ sha256, pattern: 'x' }))).content).found).toBe(false);
    expect(() => checkRegexSafe('stratum\\+tcp://[a-z0-9.]+:\\d+')).not.toThrow();
  });

  it('caps result size and tests CIDR', async () => {
    const big = ctx();
    big.kb = { ...DEMO_KB, families: Array.from({ length: 50 }, (_, i) => ({ ...DEMO_KB.families[0]!, id: `f${i}`, notes: 'frp '.repeat(100) })) };
    const out = await executeTool(big, 'kb_search', '{"query":"frp"}');
    expect(Buffer.byteLength(out.content)).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
    expect(cidrContains('10.0.0.0/8', '10.2.3.4')).toBe(true);
    expect(cidrContains('10.0.0.0/8', '11.2.3.4')).toBe(false);
    expect(cidrContains('fd00::/8', 'fd12::1')).toBe(true);
    expect(cidrContains('fd00::/8', '10.0.0.1')).toBe(false);
  });
});
