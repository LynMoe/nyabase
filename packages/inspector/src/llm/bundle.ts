import type { BinaryFacts, NetnsFacts, ProcessFacts } from '../model/facts.js';
import type { Evidence } from '../model/evidence.js';
import { processKey, SubjectKind, type SubjectRef } from '../model/subjects.js';

/*
 * Evidence bundle for one subject. `trusted` holds what the inspector itself
 * derived (ids, numbers, booleans, grades); `untrusted` holds every string a
 * workload user can influence, each truncated. The whole bundle is capped so a
 * hostile process cannot flood the prompt.
 */

export const MAX_UNTRUSTED_STRING = 300;
export const MAX_BUNDLE_BYTES = 12 * 1024;

export interface EvidenceBundle {
  subject: SubjectRef;
  trusted: Record<string, unknown>;
  untrusted: Record<string, unknown>;
}

export interface BundleInput {
  process: ProcessFacts;
  evidence?: Evidence[];
  binary?: BinaryFacts | null;
  /** Namespaces of the process's workload (all of them, the bundle summarises). */
  netns?: NetnsFacts[];
}

/** Strips control characters and truncates; the model sees `…` where text was cut. */
export function clip(text: string, max = MAX_UNTRUSTED_STRING): string {
  const clean = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '?');
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function clipAll(list: readonly string[], count: number): string[] {
  return list.slice(0, count).map((s) => clip(s));
}

export function buildProcessBundle(input: BundleInput): EvidenceBundle {
  const { process: p, binary = null } = input;
  const netns = input.netns ?? [];
  const extraInterfaces = [...new Set(netns.flatMap((n) => n.extraInterfaces))];
  const trusted: Record<string, unknown> = {
    workload: p.workload,
    pid: p.pid,
    cpuSeconds: p.cpuSeconds,
    rssBytes: p.rssBytes,
    exeSha256: p.exeSha256,
    exeDeleted: p.exeDeleted,
    exeMemfd: p.exeMemfd,
    ancestryDepth: p.ancestry.length,
    listeningCount: p.listening.length,
    remoteCount: p.remotes.length,
    extraInterfaceCount: extraInterfaces.length,
    netnsInboundPeers: netns.reduce((max, n) => Math.max(max, n.inboundPeers), 0),
    netnsEstablished: netns.reduce((sum, n) => sum + n.establishedCount, 0),
    evidence: (input.evidence ?? []).map((e) => ({
      category: e.category,
      family: e.family,
      grade: e.grade,
      source: e.source,
      producer: e.producer,
      detail: clip(e.detail, 200),
    })),
  };
  if (binary) {
    trusted.binary = {
      format: binary.format,
      size: binary.size,
      static: binary.elf?.static ?? null,
      stripped: binary.elf?.stripped ?? null,
      upx: binary.packer.upx,
      entropy: Number(binary.packer.entropy.toFixed(2)),
      maxSectionEntropy: Number(binary.packer.maxSectionEntropy.toFixed(2)),
      yara: binary.yara.slice(0, 20),
      hasGoBuildInfo: binary.goBuildInfo !== null,
    };
  }
  const untrusted: Record<string, unknown> = {
    comm: clip(p.comm),
    argv: clipAll(p.argv, 40),
    exePath: p.exePath === null ? null : clip(p.exePath),
    scriptPath: p.scriptPath === null ? null : clip(p.scriptPath),
    libraries: clipAll(p.libraries, 40),
    ancestry: clipAll(p.ancestry, 12),
    listening: p.listening.slice(0, 20).map((l) => `${l.protocol} ${clip(l.address, 64)}:${l.port}`),
    remotes: p.remotes.slice(0, 30).map((r) => `${r.protocol} ${clip(r.address, 64)}:${r.port} ${clip(r.state, 16)}`),
    extraInterfaces: clipAll(extraInterfaces, 10),
  };
  if (binary) {
    untrusted.binaryMagic = clip(binary.magic);
    untrusted.interpreter = binary.elf?.interpreter ? clip(binary.elf.interpreter) : null;
    untrusted.needed = clipAll(binary.elf?.needed ?? [], 20);
    untrusted.goPath = binary.goBuildInfo ? clip(binary.goBuildInfo.path) : null;
    untrusted.goMainModule = binary.goBuildInfo ? clip(binary.goBuildInfo.mainModule) : null;
    untrusted.goDeps = clipAll(binary.goBuildInfo?.deps ?? [], 30);
    untrusted.rustCrates = clipAll(binary.rustCrates, 20);
    untrusted.notableStrings = clipAll(binary.notableStrings, 40);
  }
  const subject: SubjectRef = { kind: SubjectKind.Process, key: processKey(p.workload, p.pid, p.startTicks) };
  return capBundle({ subject, trusted, untrusted });
}

/** Lists in shrink order: the least informative first. */
const SHRINK_ORDER = ['notableStrings', 'goDeps', 'libraries', 'needed', 'rustCrates', 'remotes', 'ancestry', 'listening', 'argv'];

export function capBundle(bundle: EvidenceBundle, maxBytes = MAX_BUNDLE_BYTES): EvidenceBundle {
  const size = () => Buffer.byteLength(JSON.stringify(bundle));
  const lists = bundle.untrusted;
  for (let round = 0; round < 12 && size() > maxBytes; round++) {
    for (const key of SHRINK_ORDER) {
      const list = lists[key];
      if (Array.isArray(list) && list.length > 1) lists[key] = list.slice(0, Math.max(1, Math.floor(list.length / 2)));
      if (size() <= maxBytes) return bundle;
    }
  }
  if (size() > maxBytes) {
    // last resort: cut every remaining untrusted string hard
    for (const [key, value] of Object.entries(lists)) {
      if (typeof value === 'string') lists[key] = clip(value, 80);
      else if (Array.isArray(value)) lists[key] = value.slice(0, 3).map((v) => (typeof v === 'string' ? clip(v, 80) : v));
    }
  }
  return bundle;
}
