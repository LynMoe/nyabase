import { posix } from 'node:path';
import type { InspectionNetns, InspectionProcess, InspectionSnapshot, InspectionSocket } from '@nyabase/common';
import type { BinaryFacts, EndpointFacts, NetnsFacts, ProcessFacts, ProcessLaunch } from '../model/facts.js';
import type { AttributionProvider, Workload } from '../model/subjects.js';

/** Everything the rule pipeline derives from one snapshot (extractor `process` / `netns` / `endpoint`). */
export interface Extraction {
  workloads: Workload[];
  processes: ProcessFacts[];
  netns: NetnsFacts[];
  endpoints: EndpointFacts[];
  /** The supplied binary facts for executables running in the snapshot. */
  binaries: Map<string, BinaryFacts>;
  /** Executables (sha256) running in workloads that no BinaryFacts were supplied for. */
  missingFacts: string[];
  /** Snapshot processes outside any workload. */
  hostProcesses: number;
}

/**
 * Interfaces that are not evidence of anything: the loopback, the platform NIC, and the plumbing of
 * nested containers (every image ships Docker): docker0, user-defined bridges `br-<12 hex>`, veth pairs.
 */
export const IGNORED_INTERFACES: readonly RegExp[] = [/^lo$/, /^eth0$/, /^docker0$/, /^br-[0-9a-f]{12}$/, /^veth/];

/**
 * The sensor used to hash executables only up to this size (now 1 GiB, tools/sensor snapshot `DEFAULT_HASH_MAX_BYTES`;
 * fetch `DEFAULT_MAX_BYTES` 512 MiB); an unhashed executable bigger than this has no sha256 and therefore no facts.
 */
export const SENSOR_HASH_CAP_BYTES = 256 * 1024 * 1024;

const SYSTEM_LIBRARY_DIRS = ['/lib/', '/lib64/', '/usr/lib/', '/usr/lib64/', '/usr/libexec/'];

/**
 * A mapped library outside the standard system library directories (multiarch directories sit
 * under /lib and /usr/lib): `LD_PRELOAD=/tmp/payload.so sleep infinity`, a rootkit dropped next to
 * a stock binary. The exe hash then no longer says what the process is, so it cannot settle it.
 */
export function hasNonSystemLibrary(libraries: readonly string[]): boolean {
  return libraries.some((raw) => {
    const path = posix.normalize(raw.replace(/ \(deleted\)$/, ''));
    return !SYSTEM_LIBRARY_DIRS.some((dir) => path.startsWith(dir));
  });
}

/** An executable that is present but too big to have been hashed: nothing about it can be analysed. */
export function isOversizedUnhashed(p: Pick<ProcessFacts, 'exePath' | 'exeSha256' | 'exeSize'>): boolean {
  return p.exePath !== null && p.exeSha256 === null && (p.exeSize ?? 0) > SENSOR_HASH_CAP_BYTES;
}

/*
 * Interpreters, shells and runtimes: the binary says nothing about the script or code it runs.
 * The ONE list of them (exe base name; `ld.so` loaders run any program given as the first argument,
 * busybox runs an applet). Decided by name, then overruled by the binary's own facts.
 */
const INTERPRETER = /^(python[0-9.]*|node(js)?|perl[0-9.]*|ruby[0-9.]*|bash|sh|dash|ash|zsh|ksh|fish|busybox|bun|deno|php[0-9.]*|lua[0-9.]*|luajit|java)$/;
const LOADER_PREFIXES = ['ld-linux', 'ld.so', 'ld64.so', 'ld-musl'];

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function isInterpreterName(name: string): boolean {
  return INTERPRETER.test(name) || LOADER_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Facts that contradict an interpreter name: a Go build (main module present) or any YARA hit.
 * Real interpreters are C / C++ with no Go buildinfo, and the shipped YARA rules only name miners,
 * proxies, tunnels and mesh VPNs. Such a binary is a plain binary whatever it is called (`~/bin/python3`).
 */
export function contradictsInterpreter(binary: BinaryFacts | null | undefined): boolean {
  return binary != null && (binary.goBuildInfo !== null || binary.yara.length > 0);
}

/** Interpreters, shells and runtimes: the binary says nothing about the script or code it runs. */
export function isInterpreter(exePath: string | null, argv: string[], binary?: BinaryFacts | null): boolean {
  return isInterpreterName(baseName(exePath ?? argv[0] ?? '')) && !contradictsInterpreter(binary);
}

/**
 * May a binary (sha256) be investigated on its own? Not when the group is an interpreter group
 * (decided by script, not by binary) or has no hash. The investigation worker uses this on the
 * undecided group the pipeline built with the stored facts, so a renamed non-interpreter is allowed.
 */
export function isInvestigableGroup(group: { key: string; sha256: string | null; interpreter: boolean; noHash: boolean }): boolean {
  return group.sha256 !== null && !group.noHash && !group.interpreter && group.key === group.sha256;
}

const INLINE_CODE: Record<string, string[]> = {
  python: ['-c', '-m'],
  node: ['-e', '-p', '--eval', '--print'],
  perl: ['-e', '-E'],
  ruby: ['-e'],
  shell: ['-c'],
  php: ['-r'],
  lua: ['-e'],
};
const SHELLS = new Set(['bash', 'sh', 'dash', 'ash', 'zsh', 'ksh', 'fish']);
const OPTIONS_WITH_VALUE = new Set(['-W', '-X', '-r', '--require', '-I', '--import', '--loader', '--library-path', '--preload', '--audit', '--argv0', '--glibc-hwcaps-prepend']);

/** The script an interpreter runs, from argv; null when it runs inline code (-c / -m / -e), stdin, or the exe is not an interpreter. */
export function scriptPathOf(exePath: string | null, argv: string[], binary?: BinaryFacts | null): string | null {
  if (!isInterpreter(exePath, argv, binary)) return null;
  const interpreter = baseName(exePath ?? argv[0] ?? '');
  const args = argv.slice(1);
  if (interpreter === 'java') {
    const jar = args.indexOf('-jar');
    return jar >= 0 ? (args[jar + 1] ?? null) : null;
  }
  const family = interpreter.startsWith('python') ? 'python'
    : interpreter.startsWith('node') ? 'node'
      : SHELLS.has(interpreter) ? 'shell'
        : interpreter.startsWith('php') ? 'php'
          : interpreter.startsWith('lua') ? 'lua' : interpreter.replace(/[0-9.]+$/, '');
  const inline = INLINE_CODE[family] ?? [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === '--') return args[i + 1] ?? null;
    if (inline.includes(arg)) return null;
    if (OPTIONS_WITH_VALUE.has(arg)) i += 1;
    else if (!arg.startsWith('-')) return arg;
  }
  return null;
}

export function normalizeAddress(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return (mapped ? mapped[1] : address) as string;
}

function baseProtocol(protocol: string): string {
  return protocol.startsWith('tcp') ? 'tcp' : 'udp';
}

/** RFC 1918, loopback, link-local, CGNAT (100.64/10), unspecified; IPv6 loopback, ULA and link-local. */
export function isPrivateAddress(raw: string): boolean {
  const address = normalizeAddress(raw).toLowerCase();
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  return address === '::' || address === '::1' || /^f[cd]/.test(address) || /^fe[89ab]/.test(address);
}

function isListening(socket: InspectionSocket): boolean {
  return socket.protocol.startsWith('tcp') ? socket.state === 'LISTEN' : socket.state === 'UNCONN' && socket.localPort > 0;
}

/** A peer is connected (TCP established-ish or a connected UDP socket), not listening. */
function hasRemote(socket: InspectionSocket): boolean {
  return socket.remotePort > 0 && !isListening(socket) && socket.state !== 'LISTEN';
}

const listenKeyOf = (protocol: string, port: number): string => `${baseProtocol(protocol)}:${port}`;

/** `<base protocol>:<port>` of every listening socket in a netns: a connection to one of these ports is inbound. */
function listenKeysOf(sockets: readonly InspectionSocket[]): Set<string> {
  return new Set(sockets.filter(isListening).map((s) => listenKeyOf(s.protocol, s.localPort)));
}

/** Launch clues from the cgroup path (unit, nested Docker, login session); the path itself is not kept. */
export function launchOf(cgroup: string): ProcessLaunch {
  const unit = /\/system\.slice\/([^/]+\.service)(?:\/|$)/.exec(cgroup);
  return {
    service: unit ? (unit[1] as string) : null,
    nestedDocker: /\/docker-[0-9a-f]{12,}\.scope(?:\/|$)/.test(cgroup) || /\/docker\/[0-9a-f]{12,}(?:\/|$)/.test(cgroup),
    session: /\/session-\d+\.scope(?:\/|$)/.test(cgroup),
  };
}

function netnsFactsOf(workload: string, netns: InspectionNetns): NetnsFacts {
  const listenKeys = new Set<string>();
  let listeningCount = 0;
  let establishedCount = 0;
  for (const s of netns.sockets) {
    if (isListening(s)) {
      listeningCount += 1;
      listenKeys.add(listenKeyOf(s.protocol, s.localPort));
    }
    if (s.state === 'ESTABLISHED') establishedCount += 1;
  }
  const peers = new Set<string>();
  for (const s of netns.sockets) {
    if (s.state === 'ESTABLISHED' && listenKeys.has(listenKeyOf(s.protocol, s.localPort))) peers.add(normalizeAddress(s.remoteAddress));
  }
  return {
    workload,
    inode: netns.inode,
    interfaces: netns.interfaces.map((i) => ({ name: i.name, rxBytes: i.rxBytes, txBytes: i.txBytes })),
    extraInterfaces: netns.interfaces.map((i) => i.name).filter((n) => !IGNORED_INTERFACES.some((re) => re.test(n))),
    listeningCount,
    establishedCount,
    inboundPeers: peers.size,
  };
}

function ancestryOf(process: InspectionProcess, byPid: Map<number, InspectionProcess>): string[] {
  const out: string[] = [];
  const seen = new Set<number>([process.pid]);
  let parent = byPid.get(process.ppid);
  while (parent && !seen.has(parent.pid)) {
    out.push(parent.comm);
    seen.add(parent.pid);
    parent = byPid.get(parent.ppid);
  }
  return out;
}

function stripDeleted(path: string): string {
  return path.replace(/ \(deleted\)$/, '');
}

function processFactsOf(
  workload: string,
  p: InspectionProcess,
  byPid: Map<number, InspectionProcess>,
  sockets: InspectionSocket[],
  listenKeys: ReadonlySet<string>,
  clockTicks: number,
  binary: BinaryFacts | null,
): ProcessFacts {
  const mine = sockets.filter((s) => s.pids.includes(p.pid));
  const exePath = p.exe ? stripDeleted(p.exe.path) : null;
  return {
    workload,
    pid: p.pid,
    startTicks: p.startTicks,
    comm: p.comm,
    argv: p.argv,
    exePath,
    exeSha256: p.exe?.sha256 ?? null,
    exeSize: p.exe?.size ?? null,
    exeDeleted: p.exe?.deleted ?? false,
    exeMemfd: p.exe?.memfd ?? false,
    scriptPath: scriptPathOf(exePath, p.argv, binary),
    libraries: p.libraries,
    ancestry: ancestryOf(p, byPid),
    cpuSeconds: (p.utimeTicks + p.stimeTicks) / clockTicks,
    rssBytes: p.rssBytes,
    listening: mine.filter(isListening).map((s) => ({ protocol: baseProtocol(s.protocol), address: normalizeAddress(s.localAddress), port: s.localPort })),
    remotes: mine.filter(hasRemote).map((s) => ({
      protocol: baseProtocol(s.protocol),
      address: normalizeAddress(s.remoteAddress),
      port: s.remotePort,
      state: s.state,
      localPort: s.localPort,
      inbound: listenKeys.has(listenKeyOf(s.protocol, s.localPort)),
    })),
    launch: launchOf(p.cgroup),
  };
}

export function endpointFactsOf(address: string, port: number, protocol: string, names: string[] = []): EndpointFacts {
  return { address, port, protocol, names, private: isPrivateAddress(address) };
}

export function extract(
  snapshot: InspectionSnapshot,
  provider: AttributionProvider,
  binaryFacts: ReadonlyMap<string, BinaryFacts> = new Map(),
): Extraction {
  const netnsByInode = new Map(snapshot.netns.map((n) => [n.inode, n]));
  const workloads = new Map<string, Workload>();
  const members = new Map<string, InspectionProcess[]>();
  let hostProcesses = 0;
  for (const p of snapshot.processes) {
    const workload = provider.resolve(p.cgroup);
    if (!workload) {
      hostProcesses += 1;
      continue;
    }
    workloads.set(workload.id, workloads.get(workload.id) ?? workload);
    const list = members.get(workload.id) ?? [];
    list.push(p);
    members.set(workload.id, list);
  }

  const processes: ProcessFacts[] = [];
  const netns: NetnsFacts[] = [];
  const endpoints = new Map<string, EndpointFacts>();
  const listenKeysByNetns = new Map<string, Set<string>>();
  const listenKeysFor = (inode: string): Set<string> => {
    let keys = listenKeysByNetns.get(inode);
    if (!keys) {
      keys = listenKeysOf(netnsByInode.get(inode)?.sockets ?? []);
      listenKeysByNetns.set(inode, keys);
    }
    return keys;
  };
  for (const [id, list] of members) {
    // With a pid reused inside an evaluation window both the dead and the live process are listed: parent lookups want the live one.
    const byPid = new Map<number, InspectionProcess>();
    for (const p of list) {
      const prev = byPid.get(p.pid);
      if (!prev || prev.exited || !p.exited) byPid.set(p.pid, p);
    }
    const inodes = [...new Set(list.map((p) => p.netns))];
    for (const inode of inodes) {
      const ns = netnsByInode.get(inode);
      if (ns) netns.push(netnsFactsOf(id, ns));
      for (const s of ns?.sockets ?? []) {
        if (s.state === 'ESTABLISHED' && s.remotePort > 0) {
          const e = endpointFactsOf(normalizeAddress(s.remoteAddress), s.remotePort, baseProtocol(s.protocol));
          endpoints.set(`${e.protocol}:${e.address}:${e.port}`, e);
        }
      }
    }
    for (const p of list) {
      processes.push(processFactsOf(id, p, byPid, netnsByInode.get(p.netns)?.sockets ?? [], listenKeysFor(p.netns), snapshot.host.clockTicks, binaryFacts.get(p.exe?.sha256 ?? '') ?? null));
    }
  }

  const running = new Set(processes.map((p) => p.exeSha256).filter((s): s is string => s !== null));
  const binaries = new Map<string, BinaryFacts>();
  const missingFacts: string[] = [];
  for (const sha of [...running].sort()) {
    const facts = binaryFacts.get(sha);
    if (facts) binaries.set(sha, facts);
    else missingFacts.push(sha);
  }
  return {
    workloads: [...workloads.values()],
    processes,
    netns,
    endpoints: [...endpoints.values()],
    binaries,
    missingFacts,
    hostProcesses,
  };
}
