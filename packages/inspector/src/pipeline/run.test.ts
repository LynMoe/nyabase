import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { zInspectionSnapshot } from '@nyabase/common';
import { describe, expect, it } from 'vitest';
import { loadFactsDir } from '../analyzers/binary-facts.js';
import { NyabaseAttribution, loadInventory } from '../attribution/nyabase.js';
import { defaultKbDir } from '../kb/default-dir.js';
import { loadKb } from '../kb/load.js';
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
    expect(python?.remotes).toEqual([{ protocol: 'tcp', address: '198.18.0.7', port: 443, state: 'ESTABLISHED' }]);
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
  it('explains legitimate processes with allowed categories', () => {
    expect(find(A, 'sshd', 'devtools')).toMatchObject({ grade: 'strong', allowed: true });
    expect(find(A, 'systemd', 'devtools')?.grade).toBe('strong');
  });
  it('flags a miner and a tunnel, using binary facts', () => {
    expect(find(B, 'xmrig', 'mining')?.grade).toBe('strong');
    const frpc = find(B, 'frpc', 'tunnel');
    expect(frpc?.grade).toBe('definite');
    expect(frpc?.evidence.some((e) => e.producer === 'frp-go-main')).toBe(true);
  });
  it('does not read the site fake-ip range (198.18/15) as evidence and leaves the process undecided', () => {
    expect(fused.findings.some((f) => f.category === 'proxy_client')).toBe(false);
    const undecided = report.undecided.map((u) => u.comm);
    expect(undecided).toContain('python3');
    expect(undecided).toContain('mystery');
    expect(undecided).not.toContain('sshd');
    expect(report.undecided.find((u) => u.comm === 'python3')?.score).toBeGreaterThan(0);
  });
  it('produces a stable report', () => {
    expect(report.counts.workloads).toBe(3);
    expect(report.counts.findings.definite).toBeGreaterThanOrEqual(2);
    expect(run(true).fused.findings.map((f) => f.evidence.map((e) => e.id))).toEqual(fused.findings.map((f) => f.evidence.map((e) => e.id)));
    const md = renderMarkdown(report);
    expect(md).toContain('alice-gpu1');
    expect(md).toContain('未定论进程');
  });
  it('without binary facts the rules still run and the report lists the missing facts', () => {
    const noFacts = run(false);
    expect(noFacts.report.counts.missingFacts).toBe(8);
    expect(noFacts.fused.findings.some((f) => f.evidence.some((e) => e.producer === 'frp-go-main'))).toBe(false);
  });
});
