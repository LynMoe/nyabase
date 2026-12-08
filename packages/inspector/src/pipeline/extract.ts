import type { InspectionNetns, InspectionProcess, InspectionSnapshot, InspectionSocket } from '@nyabase/common';
import type { BinaryFacts, EndpointFacts, NetnsFacts, ProcessFacts } from '../model/facts.js';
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

const INTERPRETER = /^(python[0-9.]*|node(js)?|perl|ruby|bash|sh|dash|java)$/;

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** Interpreters, shells and runtimes: the binary says nothing about the script or code it runs. */
export function isInterpreter(exePath: string | null, argv: string[]): boolean {
  return INTERPRETER.test(baseName(exePath ?? argv[0] ?? ''));
}

const INLINE_CODE: Record<string, string[]> = {
  python: ['-c', '-m'],
  node: ['-e', '-p', '--eval', '--print'],
  perl: ['-e', '-E'],
  ruby: ['-e'],
  shell: ['-c'],
};
const OPTIONS_WITH_VALUE = new Set(['-W', '-X', '-r', '--require', '-I', '--import', '--loader']);

/** The script an interpreter runs, from argv; null when it runs inline code (-c / -m / -e), stdin, or the exe is not an interpreter. */
export function scriptPathOf(exePath: string | null, argv: string[]): string | null {
  if (!isInterpreter(exePath, argv)) return null;
  const interpreter = baseName(exePath ?? argv[0] ?? '');
  const args = argv.slice(1);
  if (interpreter === 'java') {
    const jar = args.indexOf('-jar');
    return jar >= 0 ? (args[jar + 1] ?? null) : null;
  }
  const family = interpreter.startsWith('python') ? 'python' : interpreter.startsWith('node') ? 'node' : ['bash', 'sh', 'dash'].includes(interpreter) ? 'shell' : interpreter;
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

function normalizeAddress(address: string): string {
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

function netnsFactsOf(workload: string, netns: InspectionNetns): NetnsFacts {
  const listenKeys = new Set<string>();
  let listeningCount = 0;
  let establishedCount = 0;
  for (const s of netns.sockets) {
    if (isListening(s)) {
      listeningCount += 1;
      listenKeys.add(`${baseProtocol(s.protocol)}:${s.localPort}`);
    }
    if (s.state === 'ESTABLISHED') establishedCount += 1;
  }
  const peers = new Set<string>();
  for (const s of netns.sockets) {
    if (s.state === 'ESTABLISHED' && listenKeys.has(`${baseProtocol(s.protocol)}:${s.localPort}`)) peers.add(normalizeAddress(s.remoteAddress));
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
  clockTicks: number,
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
    exeDeleted: p.exe?.deleted ?? false,
    exeMemfd: p.exe?.memfd ?? false,
    scriptPath: scriptPathOf(exePath, p.argv),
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
    })),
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
  for (const [id, list] of members) {
    const byPid = new Map(list.map((p) => [p.pid, p]));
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
      processes.push(processFactsOf(id, p, byPid, netnsByInode.get(p.netns)?.sockets ?? [], snapshot.host.clockTicks));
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
