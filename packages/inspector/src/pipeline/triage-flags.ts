import { posix } from 'node:path';
import type { BehaviourProfile } from '../kb/format.js';
import type { BinaryFacts, ProcessFacts } from '../model/facts.js';
import { normalizeAddress } from './extract.js';
import type { EvidenceIndex } from './triage-evidence.js';
import { TriageFlagKind, type PeerDirectory, type TriageFlag } from './triage-types.js';

/*
 * Red flags (see triage-types.ts). Each is computed per process against the behaviour profile of
 * what the group claims to be, plus a few per binary. A flag is never evidence: findings are untouched.
 */

export interface FlagContext {
  peers?: PeerDirectory;
  /** Workload id -> owner username (from the Backend inventory); unknown = absent / null. */
  owners: ReadonlyMap<string, string | null>;
  categoryName: (id: string) => string;
  evidence: EvidenceIndex;
}

const LOOPBACK = /^(127\.|::1$)/;
export const isLoopback = (address: string): boolean => LOOPBACK.test(address);
/** Linux ephemeral port range: an unconnected UDP socket there is a client socket, not a service. */
const EPHEMERAL_MIN = 32768;
const TMP_DIRS = ['/tmp/', '/var/tmp/', '/dev/shm/'];
const MAX_PORTS_IN_DETAIL = 3;
const PACKED_ENTROPY = 7.2;

export type PeerClass = 'loopback' | 'own' | 'other_user' | 'platform' | 'internal' | 'external';

/** Who an address is, from the workload's point of view. Unknown owners (either side) count as own: nothing to judge. */
export function classifyPeer(raw: string, workload: string, ctx: FlagContext): PeerClass {
  const address = normalizeAddress(raw).toLowerCase();
  if (isLoopback(address)) return 'loopback';
  const peers = ctx.peers;
  if (!peers) return 'external';
  const container = peers.containerAt(address);
  if (container) {
    const mine = ctx.owners.get(workload) ?? null;
    if (container.workload === workload || mine === null || container.owner === null || container.owner === mine) return 'own';
    if (container.sharedWith.includes(mine) || peers.sharedWithOf?.(workload)?.includes(container.owner)) return 'own';
    return 'other_user';
  }
  if (peers.isPlatform(address)) return 'platform';
  return peers.isInternal(address) ? 'internal' : 'external';
}

/** An external peer for the outbound rules: not loopback, not own / shared, not platform, not internal. */
const isExternalPeer = (c: PeerClass): boolean => c === 'external' || c === 'other_user';

const exeBaseOf = (p: ProcessFacts): string | null => (p.exePath === null ? null : posix.basename(p.exePath).toLowerCase());

/** A listening socket that offers a service beyond loopback (an unconnected UDP socket on an ephemeral port is a client's). */
function isExposedListener(l: ProcessFacts['listening'][number]): boolean {
  return !isLoopback(normalizeAddress(l.address)) && (l.protocol !== 'udp' || l.port < EPHEMERAL_MIN);
}

function isNonLoopbackSocket(p: ProcessFacts): boolean {
  return p.remotes.some((r) => !isLoopback(normalizeAddress(r.address))) || p.listening.some(isExposedListener);
}

/** No socket beyond loopback in any process. */
export const isQuiet = (processes: readonly ProcessFacts[]): boolean => !processes.some(isNonLoopbackSocket);

/* ---------------------------------------------------------------- masquerade */

const KERNEL_THREAD = /^(\[.*\]|kworker|ksoftirqd|kthreadd|migration\/|rcu_|kswapd|watchdog|irq\/|kcompactd|khugepaged|kblockd)/;
/** Daemons whose names are worth borrowing. Longer than 15 characters: comm is cut, compared by prefix. */
const DAEMONS: readonly string[] = [
  'sshd', 'systemd', 'init', 'cron', 'crond', 'rsyslogd', 'dbus-daemon', 'containerd', 'dockerd', 'journald',
  'systemd-journald', 'systemd-logind', 'systemd-udevd', 'systemd-resolved', 'systemd-networkd', 'udevd', 'agetty', 'polkitd',
];
/** What a process called `init` may really be (PID 1 of a container, nested Docker's init). */
const INIT_PROGRAMS = ['init', 'systemd', 'tini', 'dumb-init', 'docker-init', 'runit', 'busybox', 's6-svscan'];

/** Multi-call programs: a daemon name legitimately run through another exe name (Ubuntu's systemd-udevd is a link to udevadm). */
const MULTICALL_ALIASES: Readonly<Record<string, readonly string[]>> = { 'systemd-udevd': ['udevadm'], udevd: ['udevadm'] };
/** Busybox applets (crond, syslogd, init in Alpine-based nested Docker) run as any daemon name, but only from these exact paths. */
const BUSYBOX_PATHS: ReadonlySet<string> = new Set(['/bin/busybox', '/usr/bin/busybox']);

function daemonName(name: string): string | null {
  return DAEMONS.find((d) => d === name || (d.length > 15 && d.slice(0, 15) === name)) ?? null;
}

/** The first word of argv[0] without its path and a trailing colon (`sshd: user [priv]` -> `sshd`). */
function argv0Token(argv: readonly string[]): string {
  const first = (argv[0] ?? '').trim();
  if (first.startsWith('[')) return first.toLowerCase();
  return posix.basename(first.split(/\s+/)[0] ?? '').replace(/:$/, '').toLowerCase();
}

function masqueradeName(p: ProcessFacts, exeBase: string): string | null {
  if (BUSYBOX_PATHS.has(p.exePath ?? '')) return null;
  const names = [p.comm.toLowerCase(), argv0Token(p.argv), (p.argv[0] ?? '').toLowerCase()];
  for (const name of names) {
    if (name === '') continue;
    if (KERNEL_THREAD.test(name)) {
      if (!exeBase.startsWith(name)) return name;
      continue;
    }
    const daemon = daemonName(name);
    if (daemon === null) continue;
    if (MULTICALL_ALIASES[daemon]?.includes(exeBase)) continue;
    if (daemon === 'init' ? INIT_PROGRAMS.some((i) => exeBase.startsWith(i)) : exeBase.startsWith(name) || exeBase.startsWith(daemon)) continue;
    return name;
  }
  return null;
}

const clip = (text: string, max = 40): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/* ---------------------------------------------------------------- per-process flags */

function exeFlags(p: ProcessFacts): TriageFlag[] {
  const out: TriageFlag[] = [];
  const flag = (kind: TriageFlagKind, detail: string): void => void out.push({ kind, workload: p.workload, pid: p.pid, detail });
  const path = p.exePath ?? '';
  if (p.exeMemfd || path.startsWith('/memfd:')) flag(TriageFlagKind.ExeLocation, '可执行文件在内存文件（memfd）中运行');
  else if (TMP_DIRS.some((dir) => path.startsWith(dir))) flag(TriageFlagKind.ExeLocation, `可执行文件位于临时目录 ${clip(posix.dirname(path), 60)}`);
  if (p.exeDeleted && isNonLoopbackSocket(p)) flag(TriageFlagKind.DeletedWithNetwork, '可执行文件已被删除，且有对外网络活动');
  const exeBase = exeBaseOf(p);
  const fake = exeBase === null ? null : masqueradeName(p, exeBase);
  if (fake !== null) flag(TriageFlagKind.Masquerade, `进程名“${clip(fake)}”像系统进程，实际程序是 ${clip(exeBase ?? '')}`);
  return out;
}

function listenerFlags(p: ProcessFacts, profile: BehaviourProfile): TriageFlag[] {
  if (profile.listen !== 'loopback') return [];
  const exposed = p.listening.filter(isExposedListener);
  if (exposed.length === 0) return [];
  const shown = exposed.slice(0, MAX_PORTS_IN_DETAIL).map((l) => `${normalizeAddress(l.address)}:${l.port}/${l.protocol}`).join('、');
  return [{ kind: TriageFlagKind.ExposedListener, workload: p.workload, pid: p.pid, detail: `监听 ${shown}，该类程序只应监听回环地址` }];
}

function inboundFlags(p: ProcessFacts, profile: BehaviourProfile, ctx: FlagContext): TriageFlag[] {
  if (profile.inbound === 'any') return [];
  const byText = new Map<string, { kind: TriageFlagKind; list: string[] }>();
  for (const r of p.remotes) {
    if (r.inbound !== true) continue;
    const peerClass = classifyPeer(r.address, p.workload, ctx);
    let flag: { kind: TriageFlagKind; text: string } | null = null;
    if (peerClass === 'other_user') flag = { kind: TriageFlagKind.InboundOtherUser, text: '其他用户的容器连入' };
    else if (peerClass === 'external') flag = { kind: TriageFlagKind.InboundExternal, text: '外部地址连入' };
    // A profile that takes no connections at all: any non-loopback peer (own containers, platform, internal) is out of place.
    else if (profile.inbound === 'none' && peerClass !== 'loopback') flag = { kind: TriageFlagKind.InboundExternal, text: '有连入，该类程序不应接受连接' };
    if (flag === null) continue;
    const entry = byText.get(flag.text) ?? { kind: flag.kind, list: [] };
    entry.list.push(`${normalizeAddress(r.address)} → 本机端口 ${r.localPort ?? '?'}`);
    byText.set(flag.text, entry);
  }
  return [...byText].map(([text, { kind, list }]) => ({ kind, workload: p.workload, pid: p.pid, detail: `${text}：${[...new Set(list)].slice(0, MAX_PORTS_IN_DETAIL).join('、')}` }));
}

function outboundFlags(p: ProcessFacts, profile: BehaviourProfile, ctx: FlagContext): TriageFlag[] {
  const stray: string[] = [];
  const peers = new Set<string>();
  for (const r of p.remotes) {
    const address = normalizeAddress(r.address);
    // DNS is fine whatever the profile; 198.18.0.0/15 is the site's fake-IP DNS range: those are real internet hosts (external).
    if (r.protocol === 'udp' && r.port === 53) continue;
    if (!isExternalPeer(classifyPeer(address, p.workload, ctx))) continue;
    peers.add(address);
    if (r.inbound !== true && profile.outboundPorts !== 'any' && !profile.outboundPorts.includes(r.port)) stray.push(`${address}:${r.port}/${r.protocol}`);
  }
  const out: TriageFlag[] = [];
  if (stray.length > 0) out.push({ kind: TriageFlagKind.OutboundPort, workload: p.workload, pid: p.pid, detail: `出站到 ${[...new Set(stray)].slice(0, MAX_PORTS_IN_DETAIL).join('、')}，端口不在该类程序的预期内` });
  if (peers.size > profile.maxPeers) out.push({ kind: TriageFlagKind.FanOut, workload: p.workload, pid: p.pid, detail: `${peers.size} 个不同的外部对端（该类程序上限 ${profile.maxPeers}）` });
  return out;
}

function evidenceFlags(p: ProcessFacts, ctx: FlagContext): TriageFlag[] {
  const hits = ctx.evidence.prohibitedFor(p);
  if (hits.length === 0) return [];
  const shown = hits.slice(0, 2).map((e) => `${ctx.categoryName(e.category)}（${e.grade}，${clip(e.producer, 60)}）`).join('、');
  return [{ kind: TriageFlagKind.ProhibitedEvidence, workload: p.workload, pid: p.pid, detail: `存在禁止类别的证据：${shown}` }];
}

export function processFlags(p: ProcessFacts, profile: BehaviourProfile, ctx: FlagContext): TriageFlag[] {
  return [...evidenceFlags(p, ctx), ...exeFlags(p), ...listenerFlags(p, profile), ...inboundFlags(p, profile, ctx), ...outboundFlags(p, profile, ctx)];
}

/** Binary-level flags: packed. (A prohibited model suggestion is added by triage.ts, which knows the verdicts.) */
export function packedFlag(binary: BinaryFacts | null): TriageFlag[] {
  if (!binary) return [];
  if (binary.packer.upx) return [{ kind: TriageFlagKind.Packed, workload: null, pid: null, detail: '可执行文件经 UPX 加壳' }];
  if (binary.packer.maxSectionEntropy > PACKED_ENTROPY) {
    return [{ kind: TriageFlagKind.Packed, workload: null, pid: null, detail: `代码段熵 ${binary.packer.maxSectionEntropy.toFixed(2)}，疑似加壳或加密` }];
  }
  return [];
}
