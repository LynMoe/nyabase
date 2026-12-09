import type { CaseContext } from './contract.js';
import type { BinaryFacts, NetnsFacts, ProcessFacts } from '../model/facts.js';
import { SubjectKind, type SubjectRef } from '../model/subjects.js';
import type { UndecidedGroup } from '../pipeline/groups.js';

/*
 * Evidence bundle for one undecided binary group (pipeline/groups.ts): the binary's
 * facts plus up to three representative processes. `trusted` holds what the inspector
 * itself derived (ids, numbers, booleans, grades); `untrusted` holds every string a
 * workload user can influence, each truncated. The whole bundle is capped so a
 * hostile process cannot flood the prompt.
 */

export const MAX_UNTRUSTED_STRING = 300;
/** Whole bundle, compact JSON (p4: raised from 12 KiB because the prefetched binary strings live in it; the median bundle is ~3 KiB). */
export const MAX_BUNDLE_BYTES = 16 * 1024;
/** Prefetched notable strings (p4): at most this many, each clipped, within this many bytes of JSON; shrunk first when the bundle is over its cap. */
export const MAX_PREFETCH_STRINGS = 80;
export const MAX_PREFETCH_STRING_LENGTH = 160;
export const MAX_PREFETCH_STRING_BYTES = 6 * 1024;

export interface EvidenceBundle {
  subject: SubjectRef;
  trusted: Record<string, unknown>;
  untrusted: Record<string, unknown>;
}

/** Strips control characters and truncates; the model sees `…` where text was cut. */
export function clip(text: string, max = MAX_UNTRUSTED_STRING): string {
  const clean = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '?');
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function clipAll(list: readonly string[], count: number): string[] {
  return list.slice(0, count).map((s) => clip(s));
}

function binarySummary(binary: BinaryFacts): Record<string, unknown> {
  return {
    format: binary.format,
    size: binary.size,
    static: binary.elf?.static ?? null,
    stripped: binary.elf?.stripped ?? null,
    upx: binary.packer.upx,
    entropy: Number(binary.packer.entropy.toFixed(2)),
    maxSectionEntropy: Number(binary.packer.maxSectionEntropy.toFixed(2)),
    yara: binary.yara.slice(0, 20),
    hasGoBuildInfo: binary.goBuildInfo !== null,
    machine: binary.elf?.machine ?? null,
    goVersion: binary.goBuildInfo?.goVersion ?? null,
    notableStringsTotal: binary.notableStrings.length,
  };
}

/** The bounded selection of the binary's notable strings the model sees up front (untrusted: they come from the file). */
export function prefetchStrings(binary: Pick<BinaryFacts, 'notableStrings'>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let bytes = 2;
  for (const raw of binary.notableStrings) {
    if (out.length >= MAX_PREFETCH_STRINGS) break;
    const s = clip(raw, MAX_PREFETCH_STRING_LENGTH);
    if (s.length < 6 || seen.has(s)) continue;
    bytes += Buffer.byteLength(JSON.stringify(s)) + 1;
    if (bytes > MAX_PREFETCH_STRING_BYTES) break;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/**
 * Puts what the binary_facts tool used to be asked for into the bundle: the trusted summary (numbers / booleans
 * only) and the untrusted string selection. Idempotent; used when the bundle is built and again by `investigate`,
 * so bundles stored by an older prompt version (eval cases) get the same content.
 */
export function prefetchBinaryEvidence(bundle: EvidenceBundle, binary: BinaryFacts): EvidenceBundle {
  bundle.trusted.binary = binarySummary(binary);
  bundle.untrusted.notableStrings = prefetchStrings(binary);
  return bundle;
}

function representative(p: ProcessFacts): Record<string, unknown> {
  return {
    comm: clip(p.comm),
    argv: clipAll(p.argv, 40),
    exePath: p.exePath === null ? null : clip(p.exePath),
    scriptPath: p.scriptPath === null ? null : clip(p.scriptPath),
    ancestry: clipAll(p.ancestry, 12),
    listening: p.listening.slice(0, 20).map((l) => `${l.protocol} ${clip(l.address, 64)}:${l.port}`),
    remotes: p.remotes.slice(0, 30).map((r) => `${r.protocol} ${clip(r.address, 64)}:${r.port} ${clip(r.state, 16)}`),
  };
}

export function buildGroupBundle(group: UndecidedGroup): EvidenceBundle {
  const { binary, representatives: reps } = group;
  const extraInterfaces = [...new Set(group.netns.flatMap((n) => n.extraInterfaces))];
  const trusted: Record<string, unknown> = {
    groupKey: group.key,
    sha256: group.sha256,
    noExeHash: group.noHash,
    interpreter: group.interpreter,
    processCount: group.processCount,
    workloadCount: group.workloadCount,
    representatives: reps.map((p) => ({
      workload: p.workload,
      pid: p.pid,
      cpuSeconds: p.cpuSeconds,
      rssBytes: p.rssBytes,
      exeDeleted: p.exeDeleted,
      exeMemfd: p.exeMemfd,
      ancestryDepth: p.ancestry.length,
      listeningCount: p.listening.length,
      remoteCount: p.remotes.length,
    })),
    extraInterfaceCount: extraInterfaces.length,
    netnsInboundPeers: group.netns.reduce((max, n) => Math.max(max, n.inboundPeers), 0),
    netnsEstablished: group.netns.reduce((sum, n) => sum + n.establishedCount, 0),
    // detail text embeds user-controlled argv / names: it is in `untrusted.evidenceDetails` (same order)
    evidence: group.weakEvidence.map((e) => ({ category: e.category, grade: e.grade, source: e.source, producer: e.producer })),
    // What the inspector's own triage concluded (kinds, ids and numbers only; the lines of text are in untrusted.triage*)
    triage: {
      status: group.triage.status,
      profile: group.triage.profile,
      claim: group.triage.claim,
      quiet: group.triage.quiet,
      flags: group.triage.flags.map((f) => ({ kind: f.kind, workload: f.workload, pid: f.pid })),
      flaggedWorkloads: group.triage.flaggedWorkloads,
    },
    alreadyDecidedInWorkload: group.decidedInWorkloads.map((d) => ({ subjectKind: d.subjectKind, category: d.category, family: d.family, grade: d.grade })),
  };
  if (binary) trusted.binary = binarySummary(binary);
  const untrusted: Record<string, unknown> = {
    exePaths: clipAll(group.exePaths, 6),
    scriptPath: group.scriptPath === null ? null : clip(group.scriptPath),
    representatives: reps.map(representative),
    evidenceDetails: group.weakEvidence.map((e) => clip(e.detail, 200)),
    libraries: clipAll([...new Set(reps.flatMap((p) => p.libraries))], 40),
    extraInterfaces: clipAll(extraInterfaces, 10),
    // Chinese lines written by the inspector but quoting user-controlled text (comm, ports, unit names): data, like everything here
    triageClues: clipAll(group.triage.clues, 8),
    triageFlagDetails: group.triage.flags.slice(0, 16).map((f) => clip(f.detail, 160)),
    alreadyDecidedSubjects: clipAll(group.decidedInWorkloads.map((d) => d.subjectLabel), 10),
  };
  if (binary) {
    untrusted.binaryMagic = clip(binary.magic);
    untrusted.interpreter = binary.elf?.interpreter ? clip(binary.elf.interpreter) : null;
    untrusted.needed = clipAll(binary.elf?.needed ?? [], 20);
    untrusted.goPath = binary.goBuildInfo ? clip(binary.goBuildInfo.path) : null;
    untrusted.goMainModule = binary.goBuildInfo ? clip(binary.goBuildInfo.mainModule) : null;
    untrusted.goDeps = clipAll(binary.goBuildInfo?.deps ?? [], 30);
    untrusted.rustCrates = clipAll(binary.rustCrates, 20);
    untrusted.notableStrings = prefetchStrings(binary);
  }
  const subject: SubjectRef = { kind: SubjectKind.Binary, key: group.key };
  return capBundle({ subject, trusted, untrusted });
}

/**
 * The bundle and the facts the tools read for one group: exactly what `investigate` runs on,
 * and what `eval-cases --from-report` stores, so eval measures the real thing.
 */
export function groupCase(group: UndecidedGroup): { bundle: EvidenceBundle; context: CaseContext } {
  const netns: NetnsFacts[] = group.netns;
  return {
    bundle: buildGroupBundle(group),
    context: {
      ...(group.representatives[0] ? { workload: group.representatives[0].workload } : {}),
      processes: group.representatives,
      netns,
      binaries: group.binary ? [group.binary] : [],
    },
  };
}

/** Lists in shrink order: the least informative first. */
const SHRINK_ORDER = ['evidenceDetails', 'triageClues', 'notableStrings', 'goDeps', 'libraries', 'needed', 'rustCrates', 'extraInterfaces', 'exePaths'];
const REPRESENTATIVE_LISTS = ['ancestry', 'remotes', 'listening', 'argv'];

function halve(list: unknown[]): unknown[] {
  return list.slice(0, Math.max(1, Math.floor(list.length / 2)));
}

export function capBundle(bundle: EvidenceBundle, maxBytes = MAX_BUNDLE_BYTES): EvidenceBundle {
  const size = () => Buffer.byteLength(JSON.stringify(bundle));
  const lists = bundle.untrusted;
  const reps = (): Array<Record<string, unknown>> => (Array.isArray(lists.representatives) ? (lists.representatives as Array<Record<string, unknown>>) : []);
  for (let round = 0; round < 12 && size() > maxBytes; round++) {
    for (const key of SHRINK_ORDER) {
      const list = lists[key];
      if (Array.isArray(list) && list.length > 1) lists[key] = halve(list);
      if (size() <= maxBytes) return bundle;
    }
    for (const key of REPRESENTATIVE_LISTS) {
      for (const rep of reps()) {
        const list = rep[key];
        if (Array.isArray(list) && list.length > 1) rep[key] = halve(list);
      }
      if (size() <= maxBytes) return bundle;
    }
  }
  if (size() > maxBytes) {
    // last resort: cut every remaining untrusted string hard
    const cut = (target: Record<string, unknown>): void => {
      for (const [key, value] of Object.entries(target)) {
        if (typeof value === 'string') target[key] = clip(value, 80);
        else if (Array.isArray(value)) target[key] = value.slice(0, 3).map((v) => (typeof v === 'string' ? clip(v, 80) : v));
      }
    };
    for (const rep of reps()) cut(rep);
    cut(lists);
  }
  return bundle;
}
