import { createHash } from 'node:crypto';
import type { BinaryFacts, NetnsFacts, ProcessFacts } from '../model/facts.js';
import type { EvidenceGrade } from '../model/evidence.js';
import { isInterpreter, isOversizedUnhashed } from './extract.js';
import { createTriager, type TriageContext } from './triage.js';
import type { GroupTriage } from './triage-types.js';

/*
 * Undecided = per binary. A process nobody has decided (no definite / strong
 * finding, no non-model verdict that explains it) belongs to a group of its
 * executable: the sha256 (the binary is adjudicated once, wherever it runs).
 * Processes without an exe hash (over the hash cap, unreadable) group by exe
 * path and are flagged; an executable over the sensor's hash cap is scored to the
 * top (it cannot be analysed at all, so padding a tool with `truncate -s 300M` must not
 * hide it). Interpreters and shells say nothing about the script they run, so their
 * group key is (sha256, script PATH): the sensor does not send script content, so the
 * script cannot be hashed. A binary whose facts contradict an interpreter name (Go build,
 * YARA hit) is a plain binary (extract.ts isInterpreter). Group keys are safe strings:
 * the sha256, or a short hash of the path, never the path itself.
 */

export interface ReportEvidence {
  id: string;
  category: string;
  source: string;
  grade: EvidenceGrade;
  producer: string;
  detail: string;
}

export interface UndecidedGroup {
  /** `<sha256>`, `<sha256>@<script path hash>` / `<sha256>@inline` for interpreters, `nohash:<path hash>` without an exe hash. */
  key: string;
  sha256: string | null;
  /** No exe hash: grouped by path (or comm). */
  noHash: boolean;
  interpreter: boolean;
  exePaths: string[];
  /** The script of an interpreter group (null = inline code or not an interpreter). */
  scriptPath: string | null;
  processCount: number;
  workloadCount: number;
  /** Up to 3 processes, distinct command lines first. */
  representatives: ProcessFacts[];
  /** Network namespaces of the representatives' workloads. */
  netns: NetnsFacts[];
  binary: BinaryFacts | null;
  /** Weak evidence on the group's processes (deduplicated). */
  weakEvidence: ReportEvidence[];
  /** Rough "worth a look" score; 0 means nothing stands out. */
  score: number;
  reasons: string[];
  /**
   * Prohibited findings already decided (strong or definite) in the representatives'
   * workloads, about other subjects. They explain workload-level facts (an interface,
   * a remote) so the model does not pin them on this group.
   */
  decidedInWorkloads: DecidedNote[];
  /** Does this group need a person? Computed from all its processes on every evaluation (triage.ts). */
  triage: GroupTriage;
}

export interface DecidedNote {
  workload: string;
  subjectKind: string;
  /** Contains user-controlled names (comm); untrusted. */
  subjectLabel: string;
  category: string;
  family: string | null;
  grade: string;
}

export interface GroupInput {
  processes: readonly ProcessFacts[];
  weakEvidenceOf: (p: ProcessFacts) => ReportEvidence[];
  binaries: ReadonlyMap<string, BinaryFacts>;
  netns: readonly NetnsFacts[];
  isAllowed: (category: string) => boolean;
  /** Decided prohibited findings per workload (see UndecidedGroup.decidedInWorkloads). */
  decidedOf?: (workload: string) => readonly DecidedNote[];
  /** What triage reads besides the processes (evidence, verdicts, peers, …); absent = nothing known beyond the processes. */
  triage?: TriageContext;
}

const LOOPBACK = /^(127\.|::1$)/;
const MAX_REPRESENTATIVES = 3;
const MAX_DECIDED_NOTES = 10;
const MAX_EXE_PATHS = 6;
const MAX_WEAK_EVIDENCE = 12;
const MAX_NETNS = 6;
/** Above every other behaviour score (a worst-case process scores about 9, red flags add up to 7): unanalysable executables head the list. */
export const OVERSIZED_UNHASHED_SCORE = 20;
/** Facts with cut-short stages may be missing evidence: worth a look, but not evidence of anything. */
export const INCOMPLETE_FACTS_SCORE = 3;

const short = (text: string, length: number): string => createHash('sha256').update(text).digest('hex').slice(0, length);

export function groupKeyOf(p: ProcessFacts, binary: BinaryFacts | null = null): { key: string; interpreter: boolean; noHash: boolean } {
  const interpreter = isInterpreter(p.exePath, p.argv, binary);
  if (p.exeSha256 === null) return { key: `nohash:${short(p.exePath ?? `comm:${p.comm}`, 16)}`, interpreter, noHash: true };
  if (!interpreter) return { key: p.exeSha256, interpreter, noHash: false };
  return { key: `${p.exeSha256}@${p.scriptPath === null ? 'inline' : short(p.scriptPath, 12)}`, interpreter, noHash: false };
}

/** Points for what a process does, without its weak evidence. */
function behaviourScore(p: ProcessFacts): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;
  const add = (points: number, reason: string): void => {
    score += points;
    reasons.push(reason);
  };
  if (isOversizedUnhashed(p)) add(OVERSIZED_UNHASHED_SCORE, 'executable over the sensor hash cap: not hashed, cannot be analysed');
  if (p.exeMemfd) add(3, 'runs from memfd');
  if (p.exeDeleted) add(3, 'executable deleted');
  const publicRemotes = p.remotes.filter((r) => !LOOPBACK.test(r.address));
  if (publicRemotes.length > 0) add(2, `${publicRemotes.length} remote connection(s)`);
  const exposed = p.listening.filter((l) => !LOOPBACK.test(l.address));
  if (exposed.length > 0) add(1, `listening on ${exposed.map((l) => `${l.protocol}/${l.port}`).join(', ')}`);
  if (p.cpuSeconds >= 3600) add(1, `${Math.round(p.cpuSeconds / 3600)} h CPU`);
  return { score, reasons };
}

function binaryScore(binary: BinaryFacts | null): { score: number; reasons: string[] } {
  if (!binary) return { score: 0, reasons: [] };
  const reasons: string[] = [];
  let score = 0;
  if (binary.incomplete !== undefined && binary.incomplete.length > 0) {
    score += INCOMPLETE_FACTS_SCORE;
    reasons.push(`analysis incomplete: ${binary.incomplete.slice(0, 6).join(', ')}`);
  }
  if (binary.packer.upx) {
    score += 2;
    reasons.push('UPX packed');
  }
  if (binary.packer.maxSectionEntropy > 7.2) {
    score += 1;
    reasons.push('high-entropy code section');
  }
  return { score, reasons };
}

/**
 * Up to MAX_REPRESENTATIVES processes, at most one per workload (the highest score, then CPU): the
 * model sees what the binary does in different workloads, and one user cannot fill every slot with
 * crafted argv of a binary he shares with others.
 */
function pickRepresentatives(members: Array<{ p: ProcessFacts; score: number }>, flagged: ReadonlySet<ProcessFacts>): ProcessFacts[] {
  const sorted = [...members].sort((a, b) => Number(flagged.has(b.p)) - Number(flagged.has(a.p)) || b.score - a.score || b.p.cpuSeconds - a.p.cpuSeconds || a.p.workload.localeCompare(b.p.workload) || a.p.pid - b.p.pid);
  const out: ProcessFacts[] = [];
  const workloads = new Set<string>();
  for (const { p } of sorted) {
    if (out.length >= MAX_REPRESENTATIVES) break;
    if (workloads.has(p.workload)) continue;
    workloads.add(p.workload);
    out.push(p);
  }
  return out;
}

/** Points a flagged group adds: any flag, and each further flagged workload (capped). */
const FLAG_SCORE = 4;
const MAX_EXTRA_WORKLOAD_SCORE = 3;

export function buildGroups(input: GroupInput): UndecidedGroup[] {
  const triager = createTriager(input.triage);
  const members = new Map<string, ProcessFacts[]>();
  for (const p of input.processes) {
    const { key } = groupKeyOf(p, p.exeSha256 === null ? null : (input.binaries.get(p.exeSha256) ?? null));
    members.set(key, [...(members.get(key) ?? []), p]);
  }
  const groups: UndecidedGroup[] = [];
  for (const [key, list] of members) {
    const first = list[0] as ProcessFacts;
    const binary = first.exeSha256 === null ? null : (input.binaries.get(first.exeSha256) ?? null);
    const { interpreter, noHash } = groupKeyOf(first, binary);
    const scored = list.map((p) => ({ p, ...behaviourScore(p) }));
    const best = scored.reduce((a, b) => (b.score > a.score ? b : a));
    const weak = new Map<string, ReportEvidence>();
    for (const p of list) for (const e of input.weakEvidenceOf(p)) weak.set(`${e.category}\0${e.producer}\0${e.detail}`, e);
    const weakCategories = new Set([...weak.values()].map((e) => e.category).filter((c) => !input.isAllowed(c)));
    const bin = binaryScore(binary);
    const reasons = [...best.reasons, ...bin.reasons];
    if (weakCategories.size > 0) reasons.unshift(`weak evidence: ${[...weakCategories].sort().join(', ')}`);
    const { triage, flaggedMembers } = triager.analyze({ members: list, binary, sha256: first.exeSha256, interpreter, noHash });
    const flagScore = triage.flags.length === 0 ? 0 : FLAG_SCORE + Math.min(MAX_EXTRA_WORKLOAD_SCORE, Math.max(0, triage.flaggedWorkloads.length - 1));
    if (flagScore > 0) reasons.push(`triage flags: ${[...new Set(triage.flags.map((f) => f.kind))].join(', ')}`);
    const representatives = pickRepresentatives(scored, flaggedMembers);
    const workloads = new Set(representatives.map((p) => p.workload));
    groups.push({
      key,
      sha256: first.exeSha256,
      noHash,
      interpreter,
      exePaths: [...new Set(list.map((p) => p.exePath).filter((x): x is string => x !== null))].sort().slice(0, MAX_EXE_PATHS),
      scriptPath: interpreter ? first.scriptPath : null,
      processCount: list.length,
      workloadCount: new Set(list.map((p) => p.workload)).size,
      representatives,
      netns: input.netns.filter((n) => workloads.has(n.workload)).slice(0, MAX_NETNS),
      binary,
      weakEvidence: [...weak.values()].slice(0, MAX_WEAK_EVIDENCE),
      score: best.score + bin.score + 3 * weakCategories.size + flagScore,
      reasons,
      decidedInWorkloads: [...workloads].flatMap((w) => input.decidedOf?.(w) ?? []).slice(0, MAX_DECIDED_NOTES),
      triage,
    });
  }
  return groups.sort((a, b) => b.score - a.score || b.processCount - a.processCount || a.key.localeCompare(b.key));
}
