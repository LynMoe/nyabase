import type { LoadedKb } from '../kb/load.js';
import { EvidenceGrade, EvidenceSource, GRADE_ORDER, isIdentityBacked, type Evidence, type Finding } from '../model/evidence.js';
import { SubjectKind, netnsKey, processKey, subjectId, type SubjectRef } from '../model/subjects.js';
import { endpointKey } from './evaluate.js';
import { hasNonSystemLibrary, type Extraction } from './extract.js';

/*
 * Fusion (design doc, "研判"). A finding is (workload, subject, category) and
 * its grade is the best the evidence supports:
 *   definite  any definite piece
 *   strong    any strong piece, or weak pieces from two or more different sources
 *             (pieces from the same source never add up)
 *   weak      otherwise
 *
 * Model evidence is capped at weak and is not independent (it reads the same facts
 * the rules read): it neither combines with another weak piece into strong nor
 * counts as a second source. It only ever adds; it never lowers anything.
 *
 * Allowed explanations need identity, not names. Process names, paths, argv, Go
 * module paths and traffic are all chosen by the workload's user, so evidence for a
 * plainly allowed category (not a grey one) is above weak only when it is identity
 * backed (`isIdentityBacked`: an adjudicated sha256 from a human or from the image
 * manifests). Anything else is capped at weak here, whatever a signature claims
 * (kb-check rejects such signatures, this is the defence in depth), and allowed
 * categories never combine weak pieces into strong. A subject with identity-backed
 * allowed evidence of grade strong or better has the weak evidence of every other
 * category voided: the allowed software explains that traffic away. Grey categories
 * never void. Voided evidence is reported, not lost.
 *
 * A verdict with explainsProcess = false decides the binary, not the processes
 * running it: it becomes a finding on the (workload, binary) subject and is never
 * spread to processes, so it cannot void process-level evidence.
 */

export interface VoidedEvidence {
  evidence: Evidence;
  /** The finding subject the evidence was voided on. */
  target: SubjectRef;
  /** Allowed categories that explained it away. */
  by: string[];
}

export interface FuseResult {
  findings: Finding[];
  voided: VoidedEvidence[];
}

/**
 * The grade a set of evidence supports (empty = weak, callers do not ask). `combine` = false
 * is the rule for allowed categories: the best single piece, no weak + weak = strong.
 */
export function gradeOf(evidence: readonly Evidence[], combine = true): EvidenceGrade {
  let best: EvidenceGrade = EvidenceGrade.Weak;
  const weakSources = new Set<string>();
  for (const e of evidence) {
    if (e.grade === EvidenceGrade.Definite) return EvidenceGrade.Definite;
    if (e.grade === EvidenceGrade.Strong) best = EvidenceGrade.Strong;
    else if (e.source !== EvidenceSource.Model) weakSources.add(e.source);
  }
  if (combine && best === EvidenceGrade.Weak && weakSources.size >= 2) return EvidenceGrade.Strong;
  return best;
}

/** The ceilings above: model evidence is weak, allowed-category evidence without content identity is weak. */
function capEvidence(e: Evidence, loaded: LoadedKb): Evidence {
  if (e.grade === EvidenceGrade.Weak) return e;
  const meta = loaded.categories.get(e.category);
  const capped = e.source === EvidenceSource.Model || (meta?.allowed === true && !meta.grey && !isIdentityBacked(e));
  return capped ? { ...e, grade: EvidenceGrade.Weak } : e;
}

function isPlainlyAllowed(loaded: LoadedKb, category: string): boolean {
  const meta = loaded.categories.get(category);
  return meta?.allowed === true && !meta.grey;
}

interface Target {
  ref: SubjectRef;
  workload: string;
  evidence: Map<string, Evidence>;
}

function targetIndex(extraction: Extraction): {
  targets: Map<string, Target>;
  expand: (evidence: Evidence) => Target[];
} {
  const targets = new Map<string, Target>();
  const direct = new Map<string, Target>();
  const add = (ref: SubjectRef, workload: string): Target => {
    const t: Target = { ref, workload, evidence: new Map() };
    targets.set(`${workload}\0${subjectId(ref)}`, t);
    direct.set(subjectId(ref), t);
    return t;
  };
  // Processes whose exe hash does not vouch for them (a foreign library is mapped, see
  // hasNonSystemLibrary): a verdict that explains processes reaches them only as the binary subject.
  const byExe = new Map<string, Target[]>();
  const tainted = new Set<string>();
  // verdicts that do not explain processes: one target per (workload, binary)
  const binaryTargets = new Map<string, Target[]>();
  const byEndpoint = new Map<string, Target[]>();
  for (const p of extraction.processes) {
    const t = add({ kind: SubjectKind.Process, key: processKey(p.workload, p.pid, p.startTicks) }, p.workload);
    if (p.exeSha256) {
      if (hasNonSystemLibrary(p.libraries)) tainted.add(p.exeSha256);
      else byExe.set(p.exeSha256, [...(byExe.get(p.exeSha256) ?? []), t]);
      const own = binaryTargets.get(p.exeSha256) ?? [];
      if (!own.some((b) => b.workload === p.workload)) {
        binaryTargets.set(p.exeSha256, [...own, add({ kind: SubjectKind.Binary, key: p.exeSha256 }, p.workload)]);
      }
    }
    for (const key of new Set(p.remotes.map((r) => endpointKey(r.protocol, r.address, r.port)))) {
      byEndpoint.set(key, [...(byEndpoint.get(key) ?? []), t]);
    }
  }
  for (const n of extraction.netns) add({ kind: SubjectKind.Netns, key: netnsKey(n.workload, n.inode) }, n.workload);
  const expand = (e: Evidence): Target[] => {
    const subject = e.subject;
    switch (subject.kind) {
      case SubjectKind.Process:
      case SubjectKind.Netns: {
        const t = direct.get(subjectId(subject));
        return t ? [t] : [];
      }
      case SubjectKind.Binary:
        if (e.explainsProcess === false) return binaryTargets.get(subject.key) ?? [];
        return [...(byExe.get(subject.key) ?? []), ...(tainted.has(subject.key) ? (binaryTargets.get(subject.key) ?? []) : [])];
      case SubjectKind.Endpoint:
        return byEndpoint.get(subject.key) ?? [];
      default:
        return [];
    }
  };
  return { targets, expand };
}

function familyOf(evidence: readonly Evidence[]): string | null {
  const score = new Map<string, { grade: number; count: number }>();
  for (const e of evidence) {
    if (e.family === null) continue;
    const s = score.get(e.family) ?? { grade: 0, count: 0 };
    s.grade = Math.max(s.grade, GRADE_ORDER[e.grade]);
    s.count += 1;
    score.set(e.family, s);
  }
  const ranked = [...score.entries()].sort((a, b) => b[1].grade - a[1].grade || b[1].count - a[1].count || a[0].localeCompare(b[0]));
  return ranked[0]?.[0] ?? null;
}

function sortEvidence(list: Evidence[]): Evidence[] {
  return [...list].sort((a, b) => GRADE_ORDER[b.grade] - GRADE_ORDER[a.grade] || a.source.localeCompare(b.source) || a.id.localeCompare(b.id));
}

function groupByCategory(list: Iterable<Evidence>): Map<string, Evidence[]> {
  const out = new Map<string, Evidence[]>();
  for (const e of list) out.set(e.category, [...(out.get(e.category) ?? []), e]);
  return out;
}

export function fuse(extraction: Extraction, evidence: readonly Evidence[], loaded: LoadedKb): FuseResult {
  const { targets, expand } = targetIndex(extraction);
  for (const raw of evidence) {
    const e = capEvidence(raw, loaded);
    for (const target of expand(e)) target.evidence.set(e.id, e);
  }

  const findings: Finding[] = [];
  const voided: VoidedEvidence[] = [];
  for (const target of targets.values()) {
    if (target.evidence.size === 0) continue;
    const byCategory = groupByCategory(target.evidence.values());
    const explainers = [...byCategory.entries()]
      .filter(([category, list]) => isPlainlyAllowed(loaded, category) && GRADE_ORDER[gradeOf(list, false)] >= GRADE_ORDER[EvidenceGrade.Strong])
      .map(([category]) => category)
      .sort();
    const kept: Evidence[] = [];
    for (const e of target.evidence.values()) {
      if (e.grade === EvidenceGrade.Weak && explainers.length > 0 && !explainers.includes(e.category)) {
        voided.push({ evidence: e, target: target.ref, by: explainers });
      } else kept.push(e);
    }
    for (const [category, list] of groupByCategory(kept)) {
      findings.push({
        workload: target.workload,
        subject: target.ref,
        category,
        family: familyOf(list),
        grade: gradeOf(list, !isPlainlyAllowed(loaded, category)),
        allowed: loaded.categories.get(category)?.allowed ?? false,
        evidence: sortEvidence(list),
        kbVersion: loaded.kb.version,
      });
    }
  }
  findings.sort((a, b) =>
    a.workload.localeCompare(b.workload) || subjectId(a.subject).localeCompare(subjectId(b.subject))
    || GRADE_ORDER[b.grade] - GRADE_ORDER[a.grade] || a.category.localeCompare(b.category));
  return { findings, voided };
}
