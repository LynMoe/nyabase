import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../cli.js';
import { parseCasesJsonl } from '../eval/cases.js';
import { parseVerdictsJsonl } from '../kb/verdicts.js';
import { startMockServer, textReply, type MockServer } from '../llm/mock-server.test-helper.js';
import type { Report } from '../pipeline/report.js';

const fx = join(__dirname, '../__fixtures__');
const tmp = () => mkdtempSync(join(tmpdir(), 'cmd-'));

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) } };
}

let server: MockServer | null = null;
afterEach(async () => { await server?.close(); server = null; });

const reportDir = tmp();
let report: Report;
beforeAll(async () => {
  const code = await main(['analyze', '--snapshot', join(fx, 'snapshot-small.json'), '--facts-dir', join(fx, 'facts'), '--inventory', join(fx, 'inventory.json'), '--out', reportDir], io().io);
  expect(code).toBe(0);
  report = JSON.parse(readFileSync(join(reportDir, 'report.json'), 'utf8')) as Report;
});

async function gateway(reply: string): Promise<string> {
  server = await startMockServer(() => textReply(reply));
  const env = join(tmp(), 'gateway.env');
  writeFileSync(env, `LITELLM_BASE_URL=${server.baseUrl}\nLITELLM_API_KEY=test-key\n`);
  return env;
}

const REPLY = JSON.stringify({
  category: 'tunnel', family: 'frp', confidence: 0.9, rationale: 'because', basis: [], nextProbes: [], by: 'human', explainsProcess: true,
});

describe('analyze --verdicts', () => {
  it('turns a verdict file into evidence and undecided drops the decided binary', async () => {
    const group = report.undecided.find((g) => !g.interpreter && g.sha256)!;
    const file = join(tmp(), 'v.jsonl');
    writeFileSync(file, `${JSON.stringify({ sha256: group.sha256, category: 'benign', by: 'human', producer: 'alice', explainsProcess: true, at: '2026-12-08T00:00:00Z' })}\n`);
    const out = tmp();
    expect(await main(['analyze', '--snapshot', join(fx, 'snapshot-small.json'), '--facts-dir', join(fx, 'facts'), '--inventory', join(fx, 'inventory.json'), '--verdicts', file, '--out', out], io().io)).toBe(0);
    const after = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')) as Report;
    expect(after.undecided.some((g) => g.key === group.key)).toBe(false);
    expect(after.counts.undecided).toBe(report.counts.undecided - 1);
  });
  it('rejects a verdict whose category the KB does not know', async () => {
    const file = join(tmp(), 'v.jsonl');
    writeFileSync(file, `${JSON.stringify({ sha256: 'a'.repeat(64), category: 'nope', by: 'human', producer: 'a', at: '2026-12-08T00:00:00Z' })}\n`);
    const { io: i, err } = io();
    expect(await main(['analyze', '--snapshot', join(fx, 'snapshot-small.json'), '--verdicts', file, '--out', tmp()], i)).toBe(1);
    expect(err.join('\n')).toMatch(/unknown category nope/);
  });
});

describe('investigate', () => {
  it('runs the model per group, appends model verdicts and writes the trace', async () => {
    const env = await gateway(REPLY);
    const out = join(tmp(), 'suggestions.jsonl');
    const { io: i, out: lines } = io();
    expect(await main(['investigate', '--report', reportDir, '--env', env, '--model', 'qwen-test', '--out', out], i)).toBe(0);
    const trace = readFileSync(out.replace(/\.jsonl$/, '.trace.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { key: string; verdict: unknown; trace: { outcome: string } });
    expect(trace).toHaveLength(report.undecided.length);
    expect(trace.every((t) => t.trace.outcome === 'verdict')).toBe(true);
    const verdicts = parseVerdictsJsonl(readFileSync(out, 'utf8'));
    expect(verdicts.length).toBeGreaterThan(0);
    // the model cannot say human / image, even when it tries
    expect(verdicts.every((v) => v.by === 'model' && v.producer === 'qwen-test' && !v.explainsProcess)).toBe(true);
    // interpreter groups have no per-binary verdict: trace only
    const interpreters = report.undecided.filter((g) => g.interpreter || g.sha256 === null).length;
    expect(verdicts.length).toBe(report.undecided.length - interpreters);
    expect(lines[0]).toMatch(/groups/);
  });
  it('--limit and --min-score bound the work; the bundle sent is the group bundle', async () => {
    const env = await gateway(REPLY);
    const out = join(tmp(), 's.jsonl');
    expect(await main(['investigate', '--report', reportDir, '--env', env, '--model', 'm', '--limit', '1', '--out', out], io().io)).toBe(0);
    expect(server!.requests).toHaveLength(1);
    const user = (server!.requests[0]!.body.messages as Array<{ role: string; content: string }>).find((m) => m.role === 'user')!.content;
    expect(user).toContain(report.undecided[0]!.key);
    expect(user).toContain('representatives');
  });
  it('needs a report', async () => {
    const { io: i, err } = io();
    expect(await main(['investigate', '--report', tmp(), '--env', '/nonexistent', '--model', 'm', '--out', join(tmp(), 'o.jsonl')], i)).toBe(1);
    expect(err.join('\n')).toMatch(/cannot read env file|no report.json/);
  });
});

describe('eval-cases and eval', () => {
  it('eval-cases writes synthetic cases on the real KB', async () => {
    const out = join(tmp(), 'sub', 'c.jsonl');
    const { io: i, out: lines } = io();
    expect(await main(['eval-cases', '--out', out, '--per-template', '1'], i)).toBe(0);
    expect(parseCasesJsonl(readFileSync(out, 'utf8')).length).toBeGreaterThan(30);
    expect(lines[0]).toMatch(/wrote \d+ cases/);
  });
  it('eval-cases takes pilot labels from a report', async () => {
    const group = report.undecided[0]!;
    const labels = join(tmp(), 'labels.jsonl');
    writeFileSync(labels, `${JSON.stringify({ key: group.key, category: 'benign', family: null, note: 'n' })}\n`);
    const out = join(tmp(), 'p.jsonl');
    expect(await main(['eval-cases', '--no-synthetic', '--from-report', reportDir, '--labels', labels, '--out', out], io().io)).toBe(0);
    const [c] = parseCasesJsonl(readFileSync(out, 'utf8'));
    expect(c!.label.by).toBe('human');
    expect(c!.id).toBe(`pilot-${group.key}`);
    expect(await main(['eval-cases', '--from-report', reportDir, '--out', out], io().io)).toBe(2);
  });
  it('eval runs group-shaped cases against the real KB', async () => {
    const cases = join(tmp(), 'c.jsonl');
    expect(await main(['eval-cases', '--out', cases, '--per-template', '1'], io().io)).toBe(0);
    const env = await gateway(REPLY);
    const out = tmp();
    expect(await main(['eval', '--env', env, '--cases', cases, '--models', 'a', '--limit', '4', '--out', out], io().io)).toBe(0);
    expect(readFileSync(join(out, 'a.jsonl'), 'utf8').trim().split('\n')).toHaveLength(4);
    expect(readFileSync(join(out, 'report.md'), 'utf8')).toMatch(/\| a \| 4 \|/);
  });
});
