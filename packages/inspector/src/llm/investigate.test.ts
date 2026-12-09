import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateSyntheticCases } from '../eval/cases-synthetic.js';
import { contextForCase } from '../eval/cases.js';
import { MAX_BUNDLE_BYTES, MAX_PREFETCH_STRINGS, buildGroupBundle, clip } from './bundle.js';
import { buildGroups } from '../pipeline/groups.js';
import { zBinaryVerdict } from '../kb/verdicts.js';
import { ChatClient } from './client.js';
import { FIXTURE_KB } from './fixture-kb.test-helper.js';
import { investigate, verdictSuggestion, withPrefetch } from './investigate.js';
import { startMockServer, textReply, toolReply, VERDICT_JSON, type MockServer } from './mock-server.test-helper.js';
import { buildSystemPrompt, buildUserMessage, PROMPT_VERSION } from './prompt.js';
import { cidrContains, executeTool, MAX_TOOL_RESULT_BYTES, type InvestigationContext } from './tools.js';
import { makeProcess, Rng } from '../eval/synthetic-builders.js';

let server: MockServer | null = null;
afterEach(async () => { await server?.close(); server = null; });

const frpCase = generateSyntheticCases({ perTemplate: 1 }).find((c) => c.id === 'syn-frpc-renamed-kworker-0')!;

async function run(handler: Parameters<typeof startMockServer>[0], options: { maxToolCalls?: number } = {}) {
  server = await startMockServer(handler);
  const client = new ChatClient({ baseUrl: server.baseUrl, apiKey: 'k', backoffMs: 1 });
  return investigate({ client, model: 'm', kb: FIXTURE_KB, bundle: frpCase.bundle, context: contextForCase(frpCase, FIXTURE_KB), ...options });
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
    expect(result.trace.cachedTokens).toBe(0);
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

describe('verdictSuggestion', () => {
  const group = { sha256: 'a'.repeat(64), interpreter: false };
  const verdict = { category: 'tunnel', family: 'frp', confidence: 0.8, rationale: 'looks\nlike frpc', basis: [], nextProbes: [] };
  it('is always a model verdict that explains nothing', () => {
    const v = verdictSuggestion(group, verdict, 'qwen', FIXTURE_KB, '2026-12-08T00:00:00Z')!;
    expect(v).toMatchObject({ by: 'model', producer: 'qwen', category: 'tunnel', family: 'frp', explainsProcess: false, sha256: group.sha256 });
    expect(v.note).toBe('looks like frpc (confidence 0.8)');
    expect(zBinaryVerdict.safeParse(v).success).toBe(true);
  });
  it('keeps benign, drops unknown / made-up categories, interpreters and path groups, and unknown families', () => {
    expect(verdictSuggestion(group, { ...verdict, category: 'benign', family: null }, 'q', FIXTURE_KB)?.category).toBe('benign');
    expect(verdictSuggestion(group, { ...verdict, category: 'unknown' }, 'q', FIXTURE_KB)).toBeNull();
    expect(verdictSuggestion(group, { ...verdict, category: 'made-up' }, 'q', FIXTURE_KB)).toBeNull();
    expect(verdictSuggestion({ ...group, interpreter: true }, verdict, 'q', FIXTURE_KB)).toBeNull();
    expect(verdictSuggestion({ ...group, sha256: null }, verdict, 'q', FIXTURE_KB)).toBeNull();
    const other = verdictSuggestion(group, { ...verdict, family: 'xmrig' }, 'q', FIXTURE_KB)!;
    expect(other.family).toBeNull();
    expect(other.note).toContain('[family claimed: xmrig]');
  });
});

describe('prompt', () => {
  it('lists the taxonomy from the KB and the untrusted rule', () => {
    const p = buildSystemPrompt(FIXTURE_KB);
    expect(p).toContain('id: mining');
    expect(p).toContain('untrusted');
    expect(p).toContain('"unknown"');
  });
});

describe('prompt p4', () => {
  it('has a system prompt that depends only on the KB, comes first, and a compact user message', async () => {
    expect(PROMPT_VERSION).toBe('p4');
    const other = generateSyntheticCases({ perTemplate: 1 }).find((c) => c.id !== frpCase.id)!;
    server = await startMockServer(() => textReply(VERDICT_JSON));
    const client = new ChatClient({ baseUrl: server.baseUrl, apiKey: 'k', backoffMs: 1 });
    for (const c of [frpCase, other]) await investigate({ client, model: 'm', kb: FIXTURE_KB, bundle: c.bundle, context: contextForCase(c, FIXTURE_KB) });
    const [a, b] = server.requests.map((r) => r.body.messages as Array<{ role: string; content: string }>);
    expect(a![0]).toEqual({ role: 'system', content: buildSystemPrompt(FIXTURE_KB) });
    expect(b![0]).toEqual(a![0]);
    expect(a![1]!.role).toBe('user');
    expect(a![1]!.content).not.toContain('\n ');
    expect(buildSystemPrompt(FIXTURE_KB)).toContain('不要再对同一个 sha256 调用 binary_facts');
    expect(buildSystemPrompt(FIXTURE_KB)).toContain('untrusted');
    expect(buildUserMessage(frpCase.bundle as never)).not.toContain('\n ');
  });

  it('prefetches binary facts: trusted numbers in trusted, bounded clipped strings in untrusted', () => {
    const binary = frpCase.context!.binaries[0]!;
    const facts = { ...binary, notableStrings: ['x'.repeat(1000), 'dup-string', 'dup-string', 'tiny', ...Array.from({ length: 300 }, (_, i) => `string-number-${i}-${'y'.repeat(40)}`)] };
    const context = { ...contextForCase(frpCase, FIXTURE_KB), binaries: { [facts.sha256]: facts } };
    const bundle: Record<string, unknown> = { ...frpCase.bundle, trusted: { ...(frpCase.bundle.trusted as object), sha256: facts.sha256 } };
    const out = withPrefetch(bundle, context);
    const summary = out.trusted.binary as Record<string, unknown>;
    expect(summary.notableStringsTotal).toBe(facts.notableStrings.length);
    expect(summary).toHaveProperty('goVersion');
    const strings = out.untrusted.notableStrings as string[];
    expect(strings.length).toBeLessThanOrEqual(MAX_PREFETCH_STRINGS);
    expect(strings[0]!.length).toBeLessThanOrEqual(161);
    expect(strings.filter((s) => s === 'dup-string')).toHaveLength(1);
    expect(strings).not.toContain('tiny');
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(MAX_BUNDLE_BYTES);
    expect(JSON.stringify(out.trusted)).not.toContain('string-number');
    // the caller's bundle is untouched; without facts for the sha256 the bundle is unchanged
    expect(bundle.untrusted).toEqual(frpCase.bundle.untrusted);
    expect(withPrefetch(frpCase.bundle, { ...context, binaries: {} })).toEqual(frpCase.bundle);
  });
});

describe('bundle', () => {
  it('truncates untrusted strings and caps the whole bundle', () => {
    const r = new Rng(1);
    const huge = 'x'.repeat(5000);
    const p = makeProcess(r, {
      comm: huge, argv: Array.from({ length: 200 }, () => huge), libraries: Array.from({ length: 200 }, (_, i) => `/lib/${huge}${i}`),
    });
    const [group] = buildGroups({ processes: [p, { ...p, pid: p.pid + 1 }, { ...p, pid: p.pid + 2 }], weakEvidenceOf: () => [], binaries: new Map(), netns: [], isAllowed: () => false });
    const bundle = buildGroupBundle(group!);
    expect(Buffer.byteLength(JSON.stringify(bundle))).toBeLessThanOrEqual(MAX_BUNDLE_BYTES);
    const reps = bundle.untrusted.representatives as Array<{ comm: string }>;
    expect(reps[0]!.comm.length).toBeLessThanOrEqual(301);
    expect(clip('a\u0000b')).toBe('a?b');
    expect(bundle.trusted.processCount).toBe(3);
    expect(bundle.subject).toEqual({ kind: 'binary', key: group!.key });
  });

  it('carries the triage: kinds and ids as trusted facts, the Chinese lines (which quote user text) as untrusted data', () => {
    const r = new Rng(2);
    const p = makeProcess(r, { comm: 'tool', argv: ['tool'] });
    const [group] = buildGroups({ processes: [p], weakEvidenceOf: () => [], binaries: new Map(), netns: [], isAllowed: () => false });
    const flagged = {
      ...group!,
      triage: {
        status: 'flagged' as const, claim: { category: 'devtools', family: null, source: 'model' as const, confidence: 0.9 }, quiet: false, profile: 'category:devtools',
        clues: ['模型判断：开发工具（0.90）', `常驻服务 ${'x'.repeat(500)}.service`],
        flags: [{ kind: 'exposed_listener' as const, workload: 'nyabase:w1', pid: 7, detail: '监听 0.0.0.0:8790' }], flaggedWorkloads: ['nyabase:w1'],
      },
    };
    const bundle = buildGroupBundle(flagged);
    expect(bundle.trusted.triage).toEqual({
      status: 'flagged', profile: 'category:devtools', claim: flagged.triage.claim, quiet: false,
      flags: [{ kind: 'exposed_listener', workload: 'nyabase:w1', pid: 7 }], flaggedWorkloads: ['nyabase:w1'],
    });
    expect(bundle.untrusted.triageFlagDetails).toEqual(['监听 0.0.0.0:8790']);
    expect((bundle.untrusted.triageClues as string[])[1]!.length).toBeLessThanOrEqual(301);
    expect(JSON.stringify(bundle.trusted)).not.toContain('0.0.0.0');
  });

});

describe('tools', () => {
  const ctx = (artifactsDir?: string): InvestigationContext => ({ ...contextForCase(frpCase, FIXTURE_KB, artifactsDir) });
  const sha = frpCase.context!.binaries[0]!.sha256;

  it('kb_search, binary_facts, endpoint_lookup, netns_detail', async () => {
    const kb = JSON.parse((await executeTool(ctx(), 'kb_search', '{"query":"frp"}')).content);
    expect(kb.families[0].id).toBe('frp');
    const facts = JSON.parse((await executeTool(ctx(), 'binary_facts', JSON.stringify({ sha256: sha }))).content);
    expect(facts.goBuildInfo.path).toContain('fatedier/frp');
    expect(JSON.parse((await executeTool(ctx(), 'binary_facts', '{"sha256":"00"}')).content).found).toBe(false);
    const ep = JSON.parse((await executeTool(ctx(), 'endpoint_lookup', '{"address":"login.tailscale.com"}')).content);
    expect(ep.kbEndpoints[0].family).toBe('tailscale');
    const ep2 = JSON.parse((await executeTool(ctx(), 'endpoint_lookup', '{"address":"x.torproject.org"}')).content);
    expect(ep2.kbEndpoints[0].family).toBe('tor');
    expect(JSON.parse((await executeTool(ctx(), 'netns_detail', '{}')).content).namespaces).toEqual([]);
  });

  it('binary_strings matches printable strings, caps matches, takes the substring literally and rejects bad input and traversal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'art-'));
    const sha256 = 'a'.repeat(64);
    const junk = Buffer.from([0, 1, 2, 255]);
    const body = Array.from({ length: 100 }, (_, i) => `stratum+tcp://pool${i}.example:3333`).join('\0');
    writeFileSync(join(dir, sha256), Buffer.concat([junk, Buffer.from(body), junk]));
    const found = JSON.parse((await executeTool(ctx(dir), 'binary_strings', JSON.stringify({ sha256, substring: 'STRATUM+tcp' }))).content);
    expect(found.matches).toHaveLength(40);
    expect(found.capped).toBe(true);
    const none = JSON.parse((await executeTool(ctx(dir), 'binary_strings', JSON.stringify({ sha256, substring: 'randomx' }))).content);
    expect(none.matches).toEqual([]);
    for (const pattern of ['', 'x'.repeat(300)]) {
      const out = await executeTool(ctx(dir), 'binary_strings', JSON.stringify({ sha256, substring: pattern }));
      expect(out.error, pattern).not.toBeNull();
    }
    expect((await executeTool(ctx(dir), 'binary_strings', JSON.stringify({ sha256: '../../etc/passwd', substring: 'x' }))).error).not.toBeNull();
    expect(JSON.parse((await executeTool(ctx(), 'binary_strings', JSON.stringify({ sha256, substring: 'x' }))).content).found).toBe(false);
    // regex syntax is plain text, so a catastrophic pattern is just a string that is not there
    const evil = JSON.parse((await executeTool(ctx(dir), 'binary_strings', JSON.stringify({ sha256, substring: '(.*a){12}b' }))).content);
    expect(evil.matches).toEqual([]);
    expect(evil.timedOut).toBe(false);
  });

  it('caps result size and tests CIDR', async () => {
    const big = ctx();
    big.kb = { ...FIXTURE_KB, families: Array.from({ length: 50 }, (_, i) => ({ ...FIXTURE_KB.families[0]!, id: `f${i}`, notes: 'frp '.repeat(100) })) };
    const out = await executeTool(big, 'kb_search', '{"query":"frp"}');
    expect(Buffer.byteLength(out.content)).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
    expect(cidrContains('10.0.0.0/8', '10.2.3.4')).toBe(true);
    expect(cidrContains('10.0.0.0/8', '11.2.3.4')).toBe(false);
    expect(cidrContains('fd00::/8', 'fd12::1')).toBe(true);
    expect(cidrContains('fd00::/8', '10.0.0.1')).toBe(false);
  });
});
