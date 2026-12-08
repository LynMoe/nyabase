import { createHash } from 'node:crypto';
import type { BinaryFacts, NetnsFacts, ProcessFacts } from '../model/facts.js';
import { groupCase } from '../llm/bundle.js';
import { buildGroups, type ReportEvidence } from '../pipeline/groups.js';
import type { EvalCase } from '../llm/contract.js';

/** Deterministic PRNG (mulberry32) so generated case files are reproducible. */
export class Rng {
  private state: number;
  constructor(seed: number) { this.state = seed >>> 0; }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number { return min + Math.floor(this.next() * (max - min + 1)); }
  pick<T>(list: readonly T[]): T { return list[this.int(0, list.length - 1)]!; }
}

export const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** A documentation-range address (RFC 5737), never a real host. */
export const ip = (r: Rng) => `203.0.113.${r.int(1, 254)}`;
export const ipB = (r: Rng) => `198.51.100.${r.int(1, 254)}`;

export interface Draft {
  id: string;
  origin: string;
  label: { category: string; family: string | null };
  process: ProcessFacts;
  binary?: BinaryFacts;
  netns?: NetnsFacts[];
  evidence?: ReportEvidence[];
}

export function makeProcess(r: Rng, over: Partial<ProcessFacts> & { comm: string; argv: string[] }): ProcessFacts {
  const workload = over.workload ?? `nyabase:synthetic-${r.int(1000, 9999)}`;
  return {
    workload,
    pid: r.int(200, 40000),
    startTicks: String(r.int(100000, 9000000)),
    exePath: `/usr/bin/${over.comm}`,
    exeSha256: sha(`exe:${over.comm}:${over.argv.join(' ')}`),
    exeDeleted: false,
    exeMemfd: false,
    scriptPath: null,
    libraries: ['/lib/x86_64-linux-gnu/libc.so.6'],
    ancestry: ['bash', 'sshd', 'init'],
    cpuSeconds: r.int(1, 5000),
    rssBytes: r.int(20, 4000) * 1024 * 1024,
    listening: [],
    remotes: [],
    ...over,
  };
}

export function makeBinary(sha256: string, over: Partial<BinaryFacts> = {}): BinaryFacts {
  return {
    sha256, size: 12_000_000, magic: 'ELF 64-bit LSB executable, x86-64', format: 'elf',
    elf: { machine: 'x86_64', static: true, stripped: true, interpreter: null, needed: [], sections: ['.text', '.rodata', '.data'] },
    goBuildInfo: null, rustCrates: [],
    packer: { upx: false, entropy: 6.1, maxSectionEntropy: 6.4 },
    yara: [], tlsh: null, notableStrings: [],
    ...over,
  };
}

export function goBinary(sha256: string, path: string, deps: string[], strings: string[] = []): BinaryFacts {
  return makeBinary(sha256, {
    goBuildInfo: { goVersion: 'go1.22.5', path, mainModule: path.split('/').slice(0, 3).join('/'), deps, settings: { CGO_ENABLED: '0' } },
    notableStrings: strings,
  });
}

export function makeNetns(workload: string, over: Partial<NetnsFacts> = {}): NetnsFacts {
  return {
    workload, inode: '4026532800',
    interfaces: [{ name: 'lo', rxBytes: 1000, txBytes: 1000 }, { name: 'eth0', rxBytes: 5_000_000, txBytes: 2_000_000 }],
    extraInterfaces: [], listeningCount: 2, establishedCount: 3, inboundPeers: 0,
    ...over,
  };
}

export function remotes(addresses: string[], port: number, state = 'ESTABLISHED') {
  return addresses.map((address) => ({ protocol: 'tcp', address, port, state }));
}

/** One process as a one-process undecided group: the bundle is the one `investigate` builds. */
export function toCase(draft: Draft): EvalCase {
  // the process runs the binary whose facts we attach
  if (draft.binary) draft.process = { ...draft.process, exeSha256: draft.binary.sha256 };
  const [group] = buildGroups({
    processes: [draft.process],
    weakEvidenceOf: () => draft.evidence ?? [],
    binaries: new Map(draft.binary ? [[draft.binary.sha256, draft.binary]] : []),
    netns: draft.netns ?? [],
    isAllowed: () => false,
  });
  const { bundle, context } = groupCase(group!);
  return {
    id: draft.id,
    origin: draft.origin,
    label: { category: draft.label.category, family: draft.label.family, by: 'provisional' },
    bundle: bundle as unknown as Record<string, unknown>,
    context,
  };
}
