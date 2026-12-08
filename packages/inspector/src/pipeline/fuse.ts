import type { LoadedKb } from '../kb/load.js';
import { EvidenceGrade, EvidenceSource, GRADE_ORDER, type Evidence, type Finding } from '../model/evidence.js';
import { SubjectKind, netnsKey, processKey, subjectId, type SubjectRef } from '../model/subjects.js';
import { endpointKey } from './evaluate.js';
import type { Extraction } from './extract.js';

/*
 * Fusion (design doc, "研判"). A finding is (workload, subject, category) and
 * its grade is the best the evidence supports:
 *   definite  any definite piece
 *   strong    any strong piece, or weak pieces from two or more different sources
 *             (pieces from the same source never add up)
 *   weak      otherwise
 * Model evidence is capped at weak and only ever adds; it never lowers anything.
 * A subject with definite/strong evidence of a plainly allowed category (not a
 * grey one) has the weak evidence of every other category voided: the allowed
 * software explains that traffic away. Voided evidence is reported, not lost.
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

/** The grade a set of evidence supports (empty = weak, callers do not ask). */
export function gradeOf(evidence: readonly Evidence[]): EvidenceGrade {
  let best: EvidenceGrade = EvidenceGrade.Weak;
  const weakSources = new Set<string>();
  for (const e of evidence) {
    if (e.grade === EvidenceGrade.Definite) return EvidenceGrade.Definite;
    if (e.grade === EvidenceGrade.Strong) best = EvidenceGrade.Strong;
    else weakSources.add(e.source);
  }
  if (best === EvidenceGrade.Weak && weakSources.size >= 2) return EvidenceGrade.Strong;
  return best;
}

function capModel(e: Evidence): Evidence {
  return e.source === EvidenceSource.Model && e.grade !== EvidenceGrade.Weak ? { ...e, grade: EvidenceGrade.Weak } : e;
}

interface Target {
  ref: SubjectRef;
  workload: string;
  evidence: Map<string, Evidence>;
}

function targetIndex(extraction: Extraction): {
  targets: Map<string, Target>;
  expand: (subject: SubjectRef) => Target[];
} {
  const targets = new Map<string, Target>();
  const add = (ref: SubjectRef, workload: string): Target => {
    const t: Target = { ref, workload, evidence: new Map() };
    targets.set(subjectId(ref), t);
    return t;
  };
  const byExe = new Map<string, Target[]>();
  const byEndpoint = new Map<string, Target[]>();
  for (const p of extraction.processes) {
    const t = add({ kind: SubjectKind.Process, key: processKey(p.workload, p.pid, p.startTicks) }, p.workload);
    if (p.exeSha256) byExe.set(p.exeSha256, [...(byExe.get(p.exeSha256) ?? []), t]);
    for (const key of new Set(p.remotes.map((r) => endpointKey(r.protocol, r.address, r.port)))) {
      byEndpoint.set(key, [...(byEndpoint.get(key) ?? []), t]);
    }
  }
  for (const n of extraction.netns) add({ kind: SubjectKind.Netns, key: netnsKey(n.workload, n.inode) }, n.workload);
  const expand = (subject: SubjectRef): Target[] => {
    switch (subject.kind) {
      case SubjectKind.Process:
      case SubjectKind.Netns: {
        const t = targets.get(subjectId(subject));
        return t ? [t] : [];
      }
      case SubjectKind.Binary:
        return byExe.get(subject.key) ?? [];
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
    const e = capModel(raw);
    for (const target of expand(e.subject)) target.evidence.set(e.id, e);
  }

  const findings: Finding[] = [];
  const voided: VoidedEvidence[] = [];
  for (const target of targets.values()) {
    if (target.evidence.size === 0) continue;
    const byCategory = groupByCategory(target.evidence.values());
    const explainers = [...byCategory.entries()]
      .filter(([category, list]) => {
        const meta = loaded.categories.get(category);
        return meta?.allowed === true && !meta.grey && GRADE_ORDER[gradeOf(list)] >= GRADE_ORDER[EvidenceGrade.Strong];
      })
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
        grade: gradeOf(list),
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
