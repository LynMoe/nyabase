import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { zInspectionSnapshot } from '@nyabase/common';
import { describe, expect, it } from 'vitest';
import { loadFactsDir } from '../analyzers/binary-facts.js';
import { NyabaseAttribution, loadInventory } from '../attribution/nyabase.js';
import { defaultKbDir } from '../kb/default-dir.js';
import { loadKb } from '../kb/load.js';
import type { BinaryVerdict } from '../kb/verdicts.js';
import { processKey } from '../model/subjects.js';
import { extract, IGNORED_INTERFACES } from './extract.js';
import { renderMarkdown } from './report.js';
import { runPipeline } from './run.js';

const fixtures = join(__dirname, '../__fixtures__');
const snapshot = zInspectionSnapshot.parse(JSON.parse(readFileSync(join(fixtures, 'snapshot-small.json'), 'utf8')));
const loaded = loadKb(defaultKbDir());
const provider = new NyabaseAttribution(loadInventory(join(fixtures, 'inventory.json')));
const A = 'nyabase:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const B = 'nyabase:11111111-2222-3333-4444-555555555555';

function run(withFacts: boolean) {
  const facts = withFacts ? loadFactsDir(join(fixtures, 'facts')).facts : undefined;
  return runPipeline({ snapshot, loaded, provider, binaryFacts: facts, now: new Date('2026-12-08T01:00:00Z') });
}

describe('extract', () => {
  const ex = extract(snapshot, provider);
  it('attributes processes to workloads and counts the rest as host', () => {
    expect(ex.workloads.map((w) => w.id).sort()).toEqual([A, B, 'nyabase:ffffffff-ffff-ffff-ffff-ffffffffffff'].sort());
    expect(ex.processes).toHaveLength(8);
    expect(ex.workloads.find((w) => w.id === A)).toMatchObject({ name: 'alice-gpu1', owner: 'alice' });
  });
  it('fills ancestry, sockets and netns facts', () => {
    const python = ex.processes.find((p) => p.comm === 'python3');
    expect(python?.ancestry).toEqual(['sshd', 'systemd']);
    expect(python?.scriptPath).toBe('train.py');
    expect(python?.remotes).toEqual([{ protocol: 'tcp', address: '198.18.0.7', port: 443, state: 'ESTABLISHED', localPort: 44000, inbound: false }]);
    const tailscaled = ex.processes.find((p) => p.comm === 'tailscaled');
    expect(tailscaled?.listening).toEqual([{ protocol: 'udp', address: '0.0.0.0', port: 41641 }]);
    expect(tailscaled?.cpuSeconds).toBeCloseTo(1.5);
    const ns = ex.netns.find((n) => n.workload === A);
    expect(ns?.extraInterfaces).toEqual(['tailscale0']);
    expect(ns).toMatchObject({ listeningCount: 2, establishedCount: 2, inboundPeers: 1 });
    expect(ex.endpoints.some((e) => e.address === '198.18.0.7' && !e.private)).toBe(true);
    expect(ex.missingFacts).toHaveLength(8);
  });
  it('ignores nested-container plumbing interfaces', () => {
    const ignored = ['lo', 'eth0', 'docker0', 'br-0123456789ab', 'veth1a2b'];
    expect(ignored.every((n) => IGNORED_INTERFACES.some((re) => re.test(n)))).toBe(true);
    expect(['virbr0', 'tun0', 'tailscale0', 'br-lan'].some((n) => IGNORED_INTERFACES.some((re) => re.test(n)))).toBe(false);
  });
});

describe('analyze end to end', () => {
  const { fused, report } = run(true);
  const find = (workload: string, comm: string, category: string) => {
    const p = extract(snapshot, provider).processes.find((x) => x.workload === workload && x.comm === comm);
    const key = processKey(workload, p?.pid ?? 0, p?.startTicks ?? '');
    return fused.findings.find((f) => f.subject.key === key && f.category === category);
  };

  it('catches tailscale from independent angles', () => {
    expect(find(A, 'tailscaled', 'mesh_vpn')?.grade).toBe('strong');
    const netns = fused.findings.find((f) => f.subject.kind === 'netns' && f.workload === A);
    expect(netns).toMatchObject({ category: 'mesh_vpn', family: 'tailscale', grade: 'definite' });
  });
  it('names alone explain nothing: sshd and systemd are only weak devtools evidence', () => {
    expect(find(A, 'sshd', 'devtools')).toMatchObject({ grade: 'weak', allowed: true });
    expect(find(A, 'systemd', 'devtools')?.grade).toBe('weak');
  });
  it('flags a miner and a tunnel, using binary facts', () => {
    expect(find(B, 'xmrig', 'mining')?.grade).toBe('strong');
    const frpc = find(B, 'frpc', 'tunnel');
    expect(frpc?.grade).toBe('definite');
    expect(frpc?.evidence.some((e) => e.producer === 'frp-go-main')).toBe(true);
  });
  it('does not read the site fake-ip range (198.18/15) as evidence; undecided processes are grouped per binary', () => {
    expect(fused.findings.some((f) => f.category === 'proxy_client')).toBe(false);
    const comms = report.undecided.flatMap((g) => g.representatives.map((p) => p.comm));
    expect(comms).toContain('python3');
    expect(comms).toContain('mystery');
    const python = report.undecided.find((g) => g.representatives.some((p) => p.comm === 'python3'))!;
    expect(python.score).toBeGreaterThan(0);
    expect(python.interpreter).toBe(true);
    expect(python.key).toMatch(/^[0-9a-f]{64}@[0-9a-f]{12}$/);
    expect(report.counts.undecided).toBe(report.undecided.length);
    expect(report.counts.undecidedProcesses).toBeGreaterThanOrEqual(report.counts.undecided);
    for (const g of report.undecided) expect(g.representatives.length).toBeLessThanOrEqual(3);
  });
  it('tells undecided groups which prohibited findings already explain their workload', () => {
    const inA = report.undecided.filter((g) => g.representatives.some((p) => p.workload === A));
    expect(inA.length).toBeGreaterThan(0);
    for (const g of inA) {
      expect(g.decidedInWorkloads).toContainEqual(expect.objectContaining({ subjectKind: 'netns', category: 'mesh_vpn', family: 'tailscale' }));
      expect(g.decidedInWorkloads.every((d) => d.category !== 'devtools')).toBe(true);
    }
  });
  it('produces a stable report', () => {
    expect(report.counts.workloads).toBe(3);
    expect(report.counts.findings.definite).toBeGreaterThanOrEqual(2);
    expect(run(true).fused.findings.map((f) => f.evidence.map((e) => e.id))).toEqual(fused.findings.map((f) => f.evidence.map((e) => e.id)));
    const md = renderMarkdown(report);
    expect(md).toContain('alice-gpu1');
    expect(md).toContain('未定论的二进制');
  });
  it('without binary facts the rules still run and the report lists the missing facts', () => {
    const noFacts = run(false);
    expect(noFacts.report.counts.missingFacts).toBe(8);
    expect(noFacts.fused.findings.some((f) => f.evidence.some((e) => e.producer === 'frp-go-main'))).toBe(false);
  });
});

describe('verdict store in the pipeline', () => {
  const ex = extract(snapshot, provider);
  const shaOf = (comm: string): string => ex.processes.find((p) => p.comm === comm)!.exeSha256!;
  const verdict = (comm: string, over: Partial<BinaryVerdict>): [string, BinaryVerdict] => [shaOf(comm), {
    sha256: shaOf(comm), category: 'devtools', family: null, by: 'human', producer: 'tester', explainsProcess: true, note: '', at: '2026-12-08T00:00:00Z', ...over,
  }];
  const analyze = (entries: Array<[string, BinaryVerdict]>) => runPipeline({
    snapshot, loaded, provider, binaryFacts: loadFactsDir(join(fixtures, 'facts')).facts, now: new Date('2026-12-08T01:00:00Z'), verdicts: new Map(entries),
  });
  const undecidedComms = (r: ReturnType<typeof analyze>) => r.report.undecided.flatMap((g) => g.representatives.map((p) => p.comm));
  const process = (r: ReturnType<typeof analyze>, comm: string) => r.extraction.processes.find((p) => p.comm === comm)!;
  const findingsOf = (r: ReturnType<typeof analyze>, comm: string) => {
    const p = process(r, comm);
    return r.fused.findings.filter((f) => f.subject.key === processKey(p.workload, p.pid, p.startTicks));
  };

  it('a human verdict is definite and decides every process running the binary', () => {
    const r = analyze([verdict('sshd', {})]);
    expect(findingsOf(r, 'sshd')).toMatchObject([{ category: 'devtools', grade: 'definite', allowed: true }]);
    expect(findingsOf(r, 'sshd')[0]!.evidence[0]).toMatchObject({ source: 'human', grade: 'definite' });
    expect(undecidedComms(r)).not.toContain('sshd');
    expect(undecidedComms(analyze([]))).toContain('sshd');
  });
  it('an image verdict is source kb; benign decides the process without a finding', () => {
    const r = analyze([verdict('sshd', { by: 'image', producer: 'ubuntu-24.04' }), verdict('systemd', { by: 'image', category: 'benign', producer: 'ubuntu-24.04' })]);
    expect(findingsOf(r, 'sshd')[0]!.evidence[0]).toMatchObject({ source: 'kb', grade: 'definite' });
    expect(findingsOf(r, 'systemd').flatMap((f) => f.evidence).filter((e) => e.producer.startsWith('verdict:'))).toEqual([]);
    expect(undecidedComms(r)).not.toContain('systemd');
  });
  it('a model verdict is weak, source model, and never decides', () => {
    const r = analyze([verdict('mystery', { by: 'model', category: 'tunnel', producer: 'qwen', explainsProcess: true })]);
    expect(findingsOf(r, 'mystery')).toMatchObject([{ category: 'tunnel', grade: 'weak' }]);
    expect(findingsOf(r, 'mystery')[0]!.evidence[0]).toMatchObject({ source: 'model', grade: 'weak' });
    expect(undecidedComms(r)).toContain('mystery');
  });
  it('a verdict that does not explain processes decides the binary only', () => {
    const r = analyze([verdict('python3', { category: 'devtools' })].map(([k, v]) => [k, { ...v, explainsProcess: false }] as [string, BinaryVerdict]));
    expect(findingsOf(r, 'python3').filter((f) => f.category === 'devtools')).toEqual([]);
    expect(undecidedComms(r)).toContain('python3');
    const p = process(r, 'python3');
    expect(r.fused.findings.some((f) => f.subject.kind === 'binary' && f.subject.key === p.exeSha256 && f.workload === p.workload)).toBe(true);
  });
});
