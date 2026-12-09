import { describe, expect, it } from 'vitest';
import { Rng, makeBinary, makeProcess, sha } from '../eval/synthetic-builders.js';
import { defaultKbDir } from '../kb/default-dir.js';
import { indexKb, loadKb, type LoadedKb } from '../kb/load.js';
import type { KbSignature } from '../kb/format.js';
import type { BinaryVerdict } from '../kb/verdicts.js';
import { EvidenceSource, type Evidence } from '../model/evidence.js';
import type { BinaryFacts, ProcessFacts } from '../model/facts.js';
import { SubjectKind } from '../model/subjects.js';
import { evaluateSignatures, endpointKey } from './evaluate.js';
import type { Extraction } from './extract.js';
import { buildGroups, type UndecidedGroup } from './groups.js';
import { TriageFlagKind, TriageStatus, type PeerDirectory } from './triage-types.js';

const loaded = loadKb(defaultKbDir());
const r = new Rng(11);
const NOW = '2026-12-09T00:00:00Z';

const WL_ALICE = 'nyabase:alice-1';
const WL_ALICE2 = 'nyabase:alice-2';
const WL_BOB = 'nyabase:bob-1';
const WL_CAROL = 'nyabase:carol-1';
const OWNERS = new Map<string, string | null>([[WL_ALICE, 'alice'], [WL_ALICE2, 'alice'], [WL_BOB, 'bob'], [WL_CAROL, 'carol']]);

const CONTAINERS: Record<string, { workload: string; owner: string | null; sharedWith: string[] }> = {
  '10.8.1.2': { workload: WL_ALICE2, owner: 'alice', sharedWith: [] },
  '10.8.1.3': { workload: WL_BOB, owner: 'bob', sharedWith: [] },
  '10.8.1.4': { workload: WL_CAROL, owner: 'carol', sharedWith: ['alice'] },
};
const peers: PeerDirectory = {
  containerAt: (address) => CONTAINERS[address.replace(/^::ffff:/i, '')] ?? null,
  isPlatform: (address) => address.startsWith('10.8.16.'),
  isInternal: (address) => address.startsWith('172.20.'),
  sharedWithOf: (workload) => (workload === WL_ALICE ? ['dave'] : []),
};
const CONTAINER_OF_DAVE = { workload: 'nyabase:dave-1', owner: 'dave', sharedWith: [] };

const out = (address: string, port: number, over: Partial<ProcessFacts['remotes'][number]> = {}) =>
  ({ protocol: 'tcp', address, port, state: 'ESTABLISHED', localPort: 50000 + (port % 1000), inbound: false, ...over });
const inn = (address: string, localPort: number) => ({ protocol: 'tcp', address, port: 40000, state: 'ESTABLISHED', localPort, inbound: true });
const listen = (address: string, port: number, protocol = 'tcp') => ({ protocol, address, port });

let counter = 0;
function proc(over: Partial<ProcessFacts> & { comm: string }): ProcessFacts {
  counter += 1;
  return makeProcess(r, { argv: [over.comm], workload: WL_ALICE, pid: 1000 + counter, startTicks: String(counter), ...over });
}

function verdict(sha256: string, over: Partial<BinaryVerdict>): BinaryVerdict {
  return { sha256, category: 'benign', family: null, by: 'image', producer: 'ubuntu-24.04', explainsProcess: false, note: '', at: '2026-12-01T00:00:00Z', ...over };
}

interface Options {
  binary?: BinaryFacts;
  verdicts?: BinaryVerdict[];
  evidence?: Evidence[];
  peers?: PeerDirectory | null;
  confidence?: number;
  kb?: LoadedKb;
}

/** Triage of the groups the given (undecided) processes form; signature evidence is computed the way the pipeline does. */
function groupsOf(processes: ProcessFacts[], options: Options = {}): UndecidedGroup[] {
  const binaries = new Map<string, BinaryFacts>();
  for (const p of processes) if (p.exeSha256 && !binaries.has(p.exeSha256)) binaries.set(p.exeSha256, options.binary && processes.length > 0 ? { ...options.binary, sha256: p.exeSha256 } : makeBinary(p.exeSha256));
  const extraction: Extraction = { workloads: [], processes, netns: [], endpoints: [], binaries, missingFacts: [], hostProcesses: 0 };
  const kb = options.kb ?? loaded;
  const evidence = [...evaluateSignatures(kb, extraction, NOW), ...(options.evidence ?? [])];
  return buildGroups({
    processes, weakEvidenceOf: () => [], binaries, netns: [], isAllowed: (c) => kb.categories.get(c)?.allowed ?? false,
    triage: {
      loaded: kb, evidence, owners: OWNERS, modelConfidence: options.confidence,
      verdicts: new Map((options.verdicts ?? []).map((v) => [v.sha256, v])),
      peers: options.peers === null ? undefined : (options.peers ?? peers),
    },
  });
}

const one = (processes: ProcessFacts[], options?: Options): UndecidedGroup => groupsOf(processes, options)[0] as UndecidedGroup;
const kinds = (g: UndecidedGroup): string[] => g.triage.flags.map((f) => f.kind).sort();
const modelSays = (p: ProcessFacts, category: string, confidence: number | null, family: string | null = null): BinaryVerdict =>
  verdict(p.exeSha256 as string, { by: 'model', producer: 'm', category, family, confidence });

describe('triage: status', () => {
  it('a quiet program is auto, even deleted, with no claim', () => {
    const quiet = proc({ comm: 'tool', listening: [listen('127.0.0.1', 8000)], remotes: [out('127.0.0.1', 8000)] });
    expect(one([quiet]).triage).toMatchObject({ status: TriageStatus.Auto, quiet: true, claim: null, profile: 'default:native' });
    expect(one([proc({ comm: 'tool2', exeDeleted: true })]).triage.status).toBe(TriageStatus.Auto);
  });

  it('a networked native binary nobody vouches for is unclaimed', () => {
    const g = one([proc({ comm: 'tool', remotes: [out('203.0.113.5', 443), out('203.0.113.6', 443), out('203.0.113.5', 443, { localPort: 50123 })] })]);
    expect(g.triage).toMatchObject({ status: TriageStatus.Unclaimed, quiet: false, flags: [] });
    expect(g.triage.clues).toContain('出站 443/tcp ×3（2 个对端）');
  });

  it('an image or human verdict of an allowed category (or benign) is a claim', () => {
    const a = proc({ comm: 'agent', remotes: [out('203.0.113.5', 443)] });
    const g = one([a], { verdicts: [verdict(a.exeSha256 as string, { category: 'devtools', family: 'ai-coding-agents' })] });
    expect(g.triage).toMatchObject({ status: TriageStatus.Auto, claim: { source: 'verdict', category: 'devtools' }, profile: 'category:devtools' });
    expect(g.triage.clues[0]).toBe('平台镜像中的程序（开发工具 / ai-coding-agents）');
    const b = proc({ comm: 'sync', remotes: [out('203.0.113.5', 2222)] });
    // a benign verdict is identity: the default identity profile allows any outbound port
    expect(one([b], { verdicts: [verdict(b.exeSha256 as string, { by: 'human', producer: 'alice' })] }).triage).toMatchObject({ status: TriageStatus.Auto, profile: 'default:identity' });
    // a prohibited image verdict is no claim (and the evidence it brings is a flag, see below)
    expect(one([b], { verdicts: [verdict(b.exeSha256 as string, { category: 'tunnel' })] }).triage.claim).toBeNull();
  });

  it('a model suggestion counts above the confidence threshold only, grey categories included', () => {
    const p = proc({ comm: 'agent', remotes: [out('203.0.113.5', 443)] });
    expect(one([p], { verdicts: [modelSays(p, 'devtools', 0.9, 'ai-coding-agents')] }).triage).toMatchObject({ status: TriageStatus.Auto, claim: { source: 'model', confidence: 0.9 }, profile: 'category:devtools' });
    const low = one([p], { verdicts: [modelSays(p, 'devtools', 0.6)] }).triage;
    expect(low.status).toBe(TriageStatus.Unclaimed);
    expect(low.clues.some((c) => c.includes('不足以采信'))).toBe(true);
    expect(one([p], { verdicts: [modelSays(p, 'devtools', null)] }).triage.status).toBe(TriageStatus.Unclaimed);
    expect(one([p], { verdicts: [modelSays(p, 'devtools', 0.6)], confidence: 0.5 }).triage.status).toBe(TriageStatus.Auto);
    expect(one([p], { verdicts: [modelSays(p, 'benign', 0.8)] }).triage.status).toBe(TriageStatus.Auto);
    expect(one([p], { verdicts: [modelSays(p, 'ide_tunnel', 0.9)] }).triage.status).toBe(TriageStatus.Auto);
    expect(one([p], { verdicts: [modelSays(p, 'unknown-category', 0.99)] }).triage.status).toBe(TriageStatus.Unclaimed);
  });

  it('a model suggestion of a prohibited category is a binary-level flag for every workload, whatever its confidence', () => {
    const a = proc({ comm: 'tool', remotes: [out('203.0.113.5', 443)] });
    const b = proc({ comm: 'tool', exeSha256: a.exeSha256, workload: WL_BOB, remotes: [out('203.0.113.5', 443)] });
    const g = one([a, b], { verdicts: [modelSays(a, 'tunnel', 0.3, 'frp')] });
    expect(g.triage.status).toBe(TriageStatus.Flagged);
    expect(g.triage.flags[0]).toMatchObject({ kind: TriageFlagKind.ModelProhibited, workload: null });
    expect(g.triage.flaggedWorkloads).toEqual([WL_ALICE, WL_BOB]);
  });

  it('scripts of an interpreter are judged by behaviour alone; hash-less networked groups are unclaimed', () => {
    const py = proc({ comm: 'python3', argv: ['python3', 'serve.py'], exePath: '/usr/bin/python3', scriptPath: 'serve.py', listening: [listen('0.0.0.0', 8000)], remotes: [out('203.0.113.5', 443)] });
    expect(one([py]).triage).toMatchObject({ status: TriageStatus.Auto, profile: 'default:interpreter' });
    const noHash = proc({ comm: 'x', exeSha256: null, remotes: [out('203.0.113.5', 443)] });
    expect(one([noHash]).triage.status).toBe(TriageStatus.Unclaimed);
    expect(one([proc({ comm: 'y', exeSha256: null })]).triage.status).toBe(TriageStatus.Auto);
  });

  it('the verdict of an interpreter binary does not select the profile of its script', () => {
    const py = proc({ comm: 'python3', argv: ['python3', 'a.py'], exePath: '/usr/bin/python3', scriptPath: 'a.py', listening: [listen('0.0.0.0', 8000)] });
    const g = one([py], { verdicts: [verdict(py.exeSha256 as string, { category: 'devtools' })] });
    expect(g.triage).toMatchObject({ status: TriageStatus.Auto, profile: 'default:interpreter' });
  });
});

describe('triage: evasions need a person', () => {
  const frpcAtVscode = (extra: Partial<ProcessFacts> = {}) => proc({
    comm: 'code-0123456789abcdef', argv: ['/home/u/.vscode-server/code-0123456789abcdef', 'x'], exePath: '/home/u/.vscode-server/code-0123456789abcdef',
    remotes: [out('203.0.113.9', 7000)], ...extra,
  });

  it('frpc renamed to a VS Code server path: the name picks devtools, port 7000 is flagged', () => {
    const g = one([frpcAtVscode()]);
    expect(g.triage.claim).toMatchObject({ source: 'kb', category: 'devtools', family: 'vscode-server' });
    expect(g.triage.status).toBe(TriageStatus.Flagged);
    expect(kinds(g)).toEqual([TriageFlagKind.OutboundPort]);
    expect(g.triage.flaggedWorkloads).toEqual([WL_ALICE]);
  });

  it('a 443 tunnel at a VS Code path with no model suggestion is never auto on the name alone', () => {
    const g = one([frpcAtVscode({ remotes: [out('203.0.113.9', 443)] })]);
    expect(g.triage).toMatchObject({ status: TriageStatus.Unclaimed, flags: [] });
    expect(g.triage.clues.some((c) => c.includes('线索'))).toBe(true);
  });

  it('the same program, once the model calls it a tunnel, is flagged', () => {
    const p = frpcAtVscode({ remotes: [out('203.0.113.9', 443)] });
    expect(one([p], { verdicts: [modelSays(p, 'tunnel', 0.9, 'frp')] }).triage.status).toBe(TriageStatus.Flagged);
  });

  it('a name never opens ports: ssh-tools by name alone keeps 80 / 443; by model or image identity it may', () => {
    const p = proc({ comm: 'tmux', argv: ['tmux', 'a'], exePath: '/home/u/bin/tmux', remotes: [out('203.0.113.9', 2222)] });
    const byName = one([p]);
    expect(byName.triage.profile).toBe('family:ssh-tools');
    expect(kinds(byName)).toEqual([TriageFlagKind.OutboundPort]);
    expect(one([p], { verdicts: [modelSays(p, 'devtools', 0.9, 'ssh-tools')] }).triage).toMatchObject({ status: TriageStatus.Auto, flags: [] });
    expect(one([p], { verdicts: [verdict(p.exeSha256 as string, { category: 'devtools', family: 'ssh-tools' })] }).triage.status).toBe(TriageStatus.Auto);
  });

  it('a model claim without a family borrows one from the name for listening only, never ports or inbound', () => {
    const p = proc({ comm: 'tmux', argv: ['tmux', 'a'], exePath: '/home/u/bin/tmux', remotes: [out('203.0.113.9', 6667)], listening: [listen('0.0.0.0', 2222)] });
    const g = one([p], { verdicts: [modelSays(p, 'devtools', 0.9)] });
    // ssh-tools listens on loopback only and devtools allows 80 / 443: the stray port is flagged, the listener too.
    expect(g.triage.profile).toBe('family:ssh-tools');
    expect(kinds(g)).toEqual([TriageFlagKind.ExposedListener, TriageFlagKind.OutboundPort].sort());
    // base-system lends listening beyond loopback, not its open ports.
    const init = proc({ comm: 'systemd', argv: ['/sbin/init'], exePath: '/usr/lib/systemd/systemd', remotes: [out('203.0.113.9', 6667)], listening: [listen('0.0.0.0', 22)] });
    const sys = one([init], { verdicts: [modelSays(init, 'devtools', 0.9)] });
    expect(sys.triage.profile).toBe('family:base-system');
    expect(kinds(sys)).toEqual([TriageFlagKind.OutboundPort]);
  });

  it('memfd and temporary directories are flagged, even for a quiet program', () => {
    expect(kinds(one([proc({ comm: 'a', exeMemfd: true, exePath: '/memfd:x' })]))).toEqual([TriageFlagKind.ExeLocation]);
    for (const dir of ['/tmp/', '/var/tmp/', '/dev/shm/']) {
      expect(kinds(one([proc({ comm: 'b', exePath: `${dir}.x/b` })]))).toEqual([TriageFlagKind.ExeLocation]);
    }
    expect(one([proc({ comm: 'c', exePath: '/home/u/tmp/c' })]).triage.status).toBe(TriageStatus.Auto);
  });

  it('a process named like a system daemon or kernel thread that is not one is flagged; the real ones are not', () => {
    const fake = one([proc({ comm: 'sshd', exePath: '/home/x/a.out', argv: ['sshd'] })]);
    expect(kinds(fake)).toEqual([TriageFlagKind.Masquerade]);
    expect(one([proc({ comm: 'kworker/0:1', exePath: '/home/x/miner', argv: ['[kworker/0:1]'] })]).triage.status).toBe(TriageStatus.Flagged);
    expect(one([proc({ comm: 'miner', exePath: '/home/x/miner', argv: ['[kthreadd]'] })]).triage.status).toBe(TriageStatus.Flagged);
    expect(one([proc({ comm: 'systemd-journal', exePath: '/home/x/j', argv: ['j'] })]).triage.status).toBe(TriageStatus.Flagged);
    for (const real of [
      proc({ comm: 'sshd', exePath: '/usr/sbin/sshd', argv: ['sshd: alice@pts/0'] }),
      proc({ comm: 'systemd-journal', exePath: '/usr/lib/systemd/systemd-journald', argv: ['/lib/systemd/systemd-journald'] }),
      proc({ comm: 'init', exePath: '/usr/lib/systemd/systemd', argv: ['/sbin/init'] }),
      proc({ comm: 'tmux: server', exePath: '/usr/bin/tmux', argv: ['tmux'] }),
      proc({ comm: '(sd-pam)', exePath: '/usr/lib/systemd/systemd', argv: ['(sd-pam)'] }),
      proc({ comm: 'MainThread', exePath: '/usr/bin/python3.10', argv: ['python3'] }),
      proc({ comm: 'pt_main_thread', exePath: '/usr/bin/python3.10', argv: ['python3'] }),
    ]) expect(kinds(one([real]))).toEqual([]);
  });

  it('multi-call aliases pass: udevadm for systemd-udevd, busybox from its exact path only', () => {
    expect(kinds(one([proc({ comm: 'systemd-udevd', exePath: '/usr/bin/udevadm', argv: ['/lib/systemd/systemd-udevd'] })]))).toEqual([]);
    expect(kinds(one([proc({ comm: 'systemd-udevd', exePath: '/home/x/udevadm-lookalike', argv: ['systemd-udevd'] })]))).toEqual([TriageFlagKind.Masquerade]);
    for (const comm of ['crond', 'syslogd', 'init']) expect(kinds(one([proc({ comm, exePath: '/bin/busybox', argv: [comm] })]))).toEqual([]);
    expect(kinds(one([proc({ comm: 'crond', exePath: '/tmp/busybox', argv: ['crond'] })]))).toContain(TriageFlagKind.Masquerade);
  });

  it('base-system daemons may listen beyond loopback (socket activation of sshd by systemd)', () => {
    const systemd = proc({ comm: 'systemd', exePath: '/usr/lib/systemd/systemd', argv: ['/sbin/init'], listening: [listen('0.0.0.0', 22), listen('::', 22)] });
    const g = one([systemd], { verdicts: [modelSays(systemd, 'devtools', 0.95, 'base-system')] });
    expect(g.triage).toMatchObject({ status: TriageStatus.Auto, profile: 'family:base-system', flags: [] });
    const other = proc({ comm: 'agent', listening: [listen('0.0.0.0', 22)] });
    expect(kinds(one([other], { verdicts: [modelSays(other, 'devtools', 0.95)] }))).toEqual([TriageFlagKind.ExposedListener]);
  });

  it('a devtools program listening beyond loopback is flagged; a udp client socket in the ephemeral range is not', () => {
    const p = proc({ comm: 'agent', listening: [listen('0.0.0.0', 8790)], remotes: [out('203.0.113.5', 443)] });
    const g = one([p], { verdicts: [modelSays(p, 'devtools', 0.9)] });
    expect(kinds(g)).toEqual([TriageFlagKind.ExposedListener]);
    expect(g.triage.flags[0]?.detail).toContain('0.0.0.0:8790');
    const quic = proc({ comm: 'agent2', listening: [listen('0.0.0.0', 51234, 'udp')], remotes: [out('203.0.113.5', 443)] });
    expect(kinds(one([quic], { verdicts: [modelSays(quic, 'devtools', 0.9)] }))).toEqual([]);
    const wg = proc({ comm: 'agent3', listening: [listen('0.0.0.0', 5353, 'udp')] });
    expect(kinds(one([wg]))).toEqual([TriageFlagKind.ExposedListener]);
    // An ephemeral udp client socket alone is no network activity: quiet, auto.
    expect(one([proc({ comm: 'resolver', listening: [listen('0.0.0.0', 45123, 'udp')] })]).triage).toMatchObject({ status: TriageStatus.Auto, quiet: true });
  });

  it('packed binaries are flagged even when quiet', () => {
    expect(kinds(one([proc({ comm: 'u' })], { binary: makeBinary('x', { packer: { upx: true, entropy: 7, maxSectionEntropy: 6 } }) }))).toEqual([TriageFlagKind.Packed]);
    expect(kinds(one([proc({ comm: 'v' })], { binary: makeBinary('x', { packer: { upx: false, entropy: 7, maxSectionEntropy: 7.5 } }) }))).toEqual([TriageFlagKind.Packed]);
    expect(one([proc({ comm: 'w' })], { binary: makeBinary('x', { packer: { upx: false, entropy: 7, maxSectionEntropy: 7.1 } }) }).triage.status).toBe(TriageStatus.Auto);
  });

  it('a deleted executable is only a flag with network activity beyond loopback', () => {
    expect(kinds(one([proc({ comm: 'd', exeDeleted: true, remotes: [out('203.0.113.5', 443)] })]))).toEqual([TriageFlagKind.DeletedWithNetwork]);
    expect(kinds(one([proc({ comm: 'e', exeDeleted: true, listening: [listen('0.0.0.0', 9000)] })]))).toContain(TriageFlagKind.DeletedWithNetwork);
    expect(one([proc({ comm: 'f', exeDeleted: true, remotes: [out('127.0.0.1', 9000)] })]).triage.status).toBe(TriageStatus.Auto);
  });

  it('evidence of a prohibited category of any grade (not the model) on a process, binary or endpoint is a flag', () => {
    const p = proc({ comm: 'tool', remotes: [out('203.0.113.5', 443)] });
    const weak = (subject: Evidence['subject'], source: EvidenceSource = EvidenceSource.KnowledgeBase): Evidence => ({
      id: `${subject.kind}-${source}`, subject, category: 'tunnel', family: 'frp', grade: 'weak', source, producer: 'p', producerVersion: '1', detail: 'd', observedAt: NOW,
    });
    const processSubject = { kind: SubjectKind.Process, key: `${p.workload}/${p.pid}@${p.startTicks}` };
    const endpoint = { kind: SubjectKind.Endpoint, key: endpointKey('tcp', '203.0.113.5', 443) };
    const binary = { kind: SubjectKind.Binary, key: p.exeSha256 as string };
    for (const subject of [processSubject, endpoint, binary]) {
      const g = one([p], { evidence: [weak(subject)], verdicts: [modelSays(p, 'devtools', 0.9)] });
      expect(kinds(g)).toEqual([TriageFlagKind.ProhibitedEvidence]);
    }
    expect(one([p], { evidence: [weak(endpoint, EvidenceSource.Model)], verdicts: [modelSays(p, 'devtools', 0.9)] }).triage.status).toBe(TriageStatus.Auto);
    // an allowed category is never a flag
    expect(one([p], { evidence: [{ ...weak(endpoint), category: 'sources' }], verdicts: [modelSays(p, 'devtools', 0.9)] }).triage.status).toBe(TriageStatus.Auto);
  });

  it('a prohibited image verdict on a binary that does not explain its processes is a flag', () => {
    const p = proc({ comm: 'tool' });
    const evidence: Evidence = { id: 'v', subject: { kind: SubjectKind.Binary, key: p.exeSha256 as string }, category: 'tunnel', family: null, grade: 'definite', source: EvidenceSource.KnowledgeBase, producer: 'verdict:image:x', producerVersion: '1', detail: 'd', observedAt: NOW, explainsProcess: false };
    expect(one([p], { evidence: [evidence] }).triage.status).toBe(TriageStatus.Flagged);
  });
});

describe('triage: peers', () => {
  const python = (remotes: ProcessFacts['remotes'], over: Partial<ProcessFacts> = {}) =>
    proc({ comm: 'python3', argv: ['python3', 'train.py'], exePath: '/usr/bin/python3', scriptPath: 'train.py', listening: [listen('0.0.0.0', 29500)], remotes, ...over });

  it('inbound from the same owner, a shared container, the platform or an internal network is fine', () => {
    for (const address of ['10.8.1.2', '10.8.16.5', '172.20.0.9', '::ffff:10.8.1.2']) {
      expect(one([python([inn(address, 29500)])]).triage, address).toMatchObject({ status: TriageStatus.Auto, flags: [] });
    }
    // carol shares her container with alice
    expect(one([python([inn('10.8.1.4', 29500)])]).triage.status).toBe(TriageStatus.Auto);
  });

  it('inbound from another user\'s container is inbound_other_user, one flag per workload', () => {
    const g = one([python([inn('10.8.1.3', 29500)]), python([inn('::ffff:10.8.1.3', 29500)], { workload: WL_ALICE2 })]);
    expect(kinds(g)).toEqual([TriageFlagKind.InboundOtherUser, TriageFlagKind.InboundOtherUser]);
    expect(g.triage.flaggedWorkloads).toEqual([WL_ALICE, WL_ALICE2]);
    expect(g.triage.flags[0]?.detail).toContain('10.8.1.3');
    expect(g.triage.clues).toContain('入站来自其他用户的容器');
  });

  it('the share counts in either direction', () => {
    // alice shares WL_ALICE with dave (sharedWithOf), so dave's container may connect
    const dave: PeerDirectory = { ...peers, containerAt: (a) => (a === '10.8.1.9' ? CONTAINER_OF_DAVE : peers.containerAt(a)) };
    expect(one([python([inn('10.8.1.9', 29500)])], { peers: dave }).triage.status).toBe(TriageStatus.Auto);
    expect(one([python([inn('10.8.1.9', 29500)], { workload: WL_BOB })], { peers: dave }).triage.status).toBe(TriageStatus.Flagged);
  });

  it('inbound from an unknown external address is inbound_external; without a peer directory every non-loopback inbound is', () => {
    expect(kinds(one([python([inn('203.0.113.77', 29500)])]))).toEqual([TriageFlagKind.InboundExternal]);
    expect(kinds(one([python([inn('10.8.1.2', 29500)])], { peers: null }))).toEqual([TriageFlagKind.InboundExternal]);
    expect(one([python([inn('127.0.0.1', 29500)])]).triage.status).toBe(TriageStatus.Auto);
  });

  it('profile inbound none makes any non-loopback inbound a flag; any allows all', () => {
    const base = loaded.kb.behaviour as NonNullable<typeof loaded.kb.behaviour>;
    const withInbound = (inbound: 'none' | 'any'): LoadedKb => ({ ...loaded, kb: { ...loaded.kb, behaviour: { ...base, defaults: { ...base.defaults, interpreter: { ...base.defaults.interpreter, inbound } } } } });
    const none = one([python([inn('10.8.1.2', 29500)])], { kb: withInbound('none') });
    expect(kinds(none)).toEqual([TriageFlagKind.InboundExternal]);
    expect(none.triage.flags[0]?.detail).toContain('该类程序不应接受连接');
    expect(one([python([inn('203.0.113.77', 29500), inn('10.8.1.3', 29500)])], { kb: withInbound('any') }).triage.status).toBe(TriageStatus.Auto);
  });

  it('outbound: DNS, own containers, the platform and internal networks are never a stray port; fake-IP and others are external', () => {
    const p = proc({ comm: 'tool', remotes: [
      out('203.0.113.53', 53, { protocol: 'udp' }), out('10.8.1.2', 8000), out('10.8.16.5', 9000), out('172.20.0.2', 5000), out('::ffff:10.8.1.4', 6000), out('127.0.0.1', 7000),
    ] });
    const g = one([p], { verdicts: [modelSays(p, 'devtools', 0.9)] });
    expect(g.triage).toMatchObject({ status: TriageStatus.Auto, flags: [] });
    expect(kinds(one([proc({ comm: 't2', remotes: [out('198.18.0.7', 7000)] })]))).toEqual([TriageFlagKind.OutboundPort]);
    expect(kinds(one([proc({ comm: 't3', remotes: [out('10.8.1.3', 7000)] })]))).toEqual([TriageFlagKind.OutboundPort]);
    expect(kinds(one([proc({ comm: 't4', remotes: [out('::ffff:203.0.113.8', 7000)] })]))).toEqual([TriageFlagKind.OutboundPort]);
  });

  it('more distinct external peers than the profile allows is fan_out', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => out(`203.0.113.${i + 1}`, 443));
    const p = proc({ comm: 'tool', remotes: many(40) });
    expect(kinds(one([p], { verdicts: [modelSays(p, 'devtools', 0.9)] }))).toEqual([TriageFlagKind.FanOut]);
    expect(one([proc({ comm: 't2', remotes: many(32) })], { verdicts: [] }).triage.flags).toEqual([]);
    expect(one([python(many(70))]).triage.flags.map((f) => f.kind)).toEqual([TriageFlagKind.FanOut]);
    expect(one([python(many(60))]).triage.status).toBe(TriageStatus.Auto);
    // ten connections to one peer are one peer
    expect(one([proc({ comm: 't3', remotes: Array.from({ length: 50 }, (_, i) => out('203.0.113.1', 443, { localPort: 40000 + i })) })]).triage.flags).toEqual([]);
  });

  it('CLIProxyAPI: own use is fine, serving other users or the outside is not', () => {
    const gateway = (remotes: ProcessFacts['remotes']) => proc({ comm: 'cli-proxy-api', exePath: '/home/u/eta/cli-proxy-api', argv: ['./cli-proxy-api'], listening: [listen('0.0.0.0', 8317)], remotes });
    const own = gateway([inn('10.8.1.2', 8317), out('203.0.113.5', 443)]);
    const model = (p: ProcessFacts) => [modelSays(p, 'devtools', 0.9, 'cli-proxy-api')];
    expect(one([own], { verdicts: model(own) }).triage).toMatchObject({ status: TriageStatus.Auto, profile: 'family:cli-proxy-api' });
    const other = gateway([inn('10.8.1.3', 8317)]);
    expect(kinds(one([other], { verdicts: model(other) }))).toEqual([TriageFlagKind.InboundOtherUser]);
    const outside = gateway([inn('203.0.113.99', 8317)]);
    expect(kinds(one([outside], { verdicts: model(outside) }))).toEqual([TriageFlagKind.InboundExternal]);
    // the name alone picks the family but does not make it auto
    expect(one([own]).triage).toMatchObject({ status: TriageStatus.Unclaimed, profile: 'family:cli-proxy-api' });
  });
});

describe('triage: groups', () => {
  it('judges all processes of the group, not only the representatives', () => {
    const exe = sha('shared-tool');
    const quiet = Array.from({ length: 5 }, (_, i) => proc({ comm: 'tool', exeSha256: exe, workload: i < 4 ? WL_ALICE : WL_BOB, startTicks: `q${i}` }));
    const bad = proc({ comm: 'tool', exeSha256: exe, workload: WL_CAROL, exePath: '/tmp/tool', remotes: [out('203.0.113.5', 443)], cpuSeconds: 1 });
    const g = one([...quiet, bad]);
    expect(g.triage.status).toBe(TriageStatus.Flagged);
    expect(g.triage.flaggedWorkloads).toEqual([WL_CAROL]);
    // the flagged workload is shown, whatever the CPU of the others
    expect(g.representatives.some((p) => p.workload === WL_CAROL)).toBe(true);
  });

  it('flags add to the score and are capped at 16, flaggedWorkloads stays complete', () => {
    const exe = sha('many');
    const list = Array.from({ length: 20 }, (_, i) => proc({ comm: 'tool', exeSha256: exe, workload: `nyabase:w${String(i).padStart(2, '0')}`, exePath: '/tmp/tool' }));
    const g = one(list);
    expect(g.triage.flags).toHaveLength(16);
    expect(g.triage.flaggedWorkloads).toHaveLength(20);
    expect(g.score).toBeGreaterThanOrEqual(4);
    expect(g.reasons.join()).toMatch(/triage flags: exe_location/);
  });

  it('keeps argv out of clues and flags', () => {
    const p = proc({ comm: 'tool', argv: ['tool', '--token', 'SECRET-TOKEN-123'], exePath: '/tmp/tool', remotes: [out('203.0.113.5', 7000)] });
    const g = one([p]);
    expect(JSON.stringify(g.triage)).not.toContain('SECRET-TOKEN-123');
  });

  it('writes launch and network clues, at most eight', () => {
    const p = proc({
      comm: 'tool', ancestry: ['bash', 'tmux: server', 'sshd', 'init'], launch: { service: 'foo.service', nestedDocker: true, session: false },
      listening: [listen('0.0.0.0', 8790)], remotes: [out('203.0.113.5', 443), inn('10.8.1.2', 8790), inn('10.8.16.5', 8790)],
    });
    const { clues } = one([p]).triage;
    expect(clues).toEqual(expect.arrayContaining(['由 SSH 会话启动', '常驻服务 foo.service', '嵌套 Docker 容器', 'tmux / screen 会话', '监听 0.0.0.0:8790', '入站来自本人的其他容器', '入站来自平台']));
    expect(clues.length).toBeLessThanOrEqual(8);
    expect(one([proc({ comm: 'quiet' })]).triage.clues).toContain('仅回环，无对外网络');
  });

  it('works without any context (offline analysis)', () => {
    const p = proc({ comm: 'tool', remotes: [out('203.0.113.5', 443)] });
    const [g] = buildGroups({ processes: [p], weakEvidenceOf: () => [], binaries: new Map(), netns: [], isAllowed: () => false });
    expect(g?.triage.status).toBe(TriageStatus.Unclaimed);
  });
});

describe('triage: content claims', () => {
  // facts of a (synthetic) Rust CLI that carries several strings of the Codex CLI: the codex-content signature claims it
  const codexFacts = (over: Partial<BinaryFacts> = {}): BinaryFacts => makeBinary('x', {
    rustCrates: ['alloc', 'core', 'std'],
    notableStrings: ['https://ab.chatgpt.com/otlp/v1/metrics', 'https://github.com/bazelbuild/starlark/blob/master/spec.md', 'https://chatgpt.com/backend-api/'],
    ...over,
  });
  const networked = (over: Partial<ProcessFacts> = {}): ProcessFacts => proc({ comm: 'tool', remotes: [out('203.0.113.5', 443)], ...over });

  it('a clean networked binary whose content matches a claim signature is auto with the family profile', () => {
    const g = one([networked()], { binary: codexFacts() });
    expect(g.triage).toMatchObject({ status: TriageStatus.Auto, claim: { source: 'content', category: 'devtools', family: 'ai-coding-agents', confidence: null }, profile: 'category:devtools', flags: [] });
    expect(g.triage.clues[0]).toBe('二进制内容符合 AI 编程助手（构建信息 / 依赖 / 内嵌字符串）');
    // the same binary without the strings is unclaimed (nothing says what it is)
    expect(one([networked()], { binary: makeBinary('x', { rustCrates: ['std'] }) }).triage.status).toBe(TriageStatus.Unclaimed);
    // too few independent facts: no claim
    expect(one([networked()], { binary: codexFacts({ notableStrings: ['https://ab.chatgpt.com/otlp/v1/metrics'] }) }).triage.status).toBe(TriageStatus.Unclaimed);
  });

  it('the family profile applies: its ports open, others do not', () => {
    expect(one([networked({ remotes: [out('203.0.113.5', 2222)] })], { binary: codexFacts() }).triage.flags.map((f) => f.kind)).toEqual([TriageFlagKind.OutboundPort]);
  });

  it('red flags still win over a content claim', () => {
    const exposed = networked({ listening: [listen('0.0.0.0', 8790)] });
    expect(kinds(one([exposed], { binary: codexFacts() }))).toEqual([TriageFlagKind.ExposedListener]);
    const strayPort = networked({ remotes: [out('203.0.113.5', 8443)] });
    expect(one([strayPort], { binary: codexFacts() }).triage.status).toBe(TriageStatus.Flagged);
    const masquerade = networked({ comm: 'sshd', argv: ['sshd'], exePath: '/home/x/agent' });
    expect(kinds(one([masquerade], { binary: codexFacts() }))).toContain(TriageFlagKind.Masquerade);
    const packed = codexFacts({ packer: { upx: true, entropy: 7.5, maxSectionEntropy: 7.5 } });
    expect(kinds(one([networked()], { binary: packed }))).toEqual([TriageFlagKind.Packed]);
    expect(one([networked()], { binary: packed }).triage.status).toBe(TriageStatus.Flagged);
  });

  it('a name or path match alone stays a clue', () => {
    const named = networked({ comm: 'code-ddc367ed5c', argv: ['/root/.vscode-server/code-ddc367ed5c8d', 'command-shell'], exePath: '/root/.vscode-server/code-ddc367ed5c8d' });
    const g = one([named], { binary: makeBinary('x', { notableStrings: [] }) });
    expect(g.triage).toMatchObject({ status: TriageStatus.Unclaimed, claim: { source: 'kb' } });
  });

  it('a verdict and a confident model suggestion win over a content claim; a confident prohibited model suggestion still flags', () => {
    const p = networked();
    const v = one([p], { binary: codexFacts(), verdicts: [verdict(p.exeSha256 as string, { category: 'benign' })] });
    expect(v.triage.claim).toMatchObject({ source: 'verdict' });
    const m = one([p], { binary: codexFacts(), verdicts: [modelSays(p, 'sources', 0.9)] });
    expect(m.triage.claim).toMatchObject({ source: 'model', category: 'sources' });
    const bad = one([p], { binary: codexFacts(), verdicts: [modelSays(p, 'tunnel', 0.9, 'frp')] });
    expect(bad.triage.status).toBe(TriageStatus.Flagged);
    // a weak model suggestion does not displace the content claim
    expect(one([p], { binary: codexFacts(), verdicts: [modelSays(p, 'sources', 0.3)] }).triage.claim).toMatchObject({ source: 'content' });
  });

  it('only binary / yara signatures of an allowed category can claim, whatever the stored knowledge base says', () => {
    const base = loaded.kb.signatures.find((x) => x.id === 'codex-content') as KbSignature;
    const withSignature = (over: Partial<KbSignature>): LoadedKb =>
      indexKb({ ...loaded.kb, signatures: [...loaded.kb.signatures.filter((x) => x.id !== 'codex-content'), { ...base, ...over }] });
    const facts = codexFacts();
    // a prohibited category: no claim (and its evidence is a red flag)
    const prohibited = one([networked()], { binary: facts, kb: withSignature({ family: 'frp', category: null }) });
    expect(prohibited.triage.claim).toBeNull();
    expect(prohibited.triage.status).toBe(TriageStatus.Flagged);
    // a process signature that reads names cannot claim
    const proc1 = one([networked({ comm: 'codexx' })], { binary: makeBinary('x'), kb: withSignature({ kind: 'process', match: "process.comm == 'codexx'" }) });
    expect(proc1.triage).toMatchObject({ status: TriageStatus.Unclaimed, claim: { source: 'kb' } });
    // claim off: the same evidence is only a clue
    expect(one([networked()], { binary: facts, kb: withSignature({ claim: false }) }).triage).toMatchObject({ status: TriageStatus.Unclaimed, claim: { source: 'kb' } });
  });
});
