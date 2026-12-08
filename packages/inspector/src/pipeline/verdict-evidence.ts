import { BENIGN_CATEGORY, VerdictBy, type BinaryVerdict } from '../kb/verdicts.js';
import { EvidenceGrade, EvidenceSource, VERDICT_PRODUCER_PREFIX, type Evidence } from '../model/evidence.js';
import { SubjectKind } from '../model/subjects.js';
import { evidenceId } from './evaluate.js';
import type { Extraction } from './extract.js';

/*
 * Verdicts become evidence on the binary subject (fuse.ts spreads it to every
 * process running that sha256):
 *   human / image  grade definite, source `human` / `kb` (content identity)
 *   model          grade weak, source `model`
 * "benign" verdicts produce no evidence; `decidedByVerdict` says which processes
 * they settle. Verdicts with explainsProcess = false keep to the binary subject.
 */

export function verdictEvidence(verdicts: ReadonlyMap<string, BinaryVerdict>, extraction: Extraction, observedAt: string): Evidence[] {
  const out: Evidence[] = [];
  const running = new Set(extraction.processes.map((p) => p.exeSha256).filter((s): s is string => s !== null));
  for (const sha of [...running].sort()) {
    const v = verdicts.get(sha);
    if (!v || v.category === BENIGN_CATEGORY) continue;
    const subject = { kind: SubjectKind.Binary, key: sha };
    const producer = `${VERDICT_PRODUCER_PREFIX}${v.by}:${v.producer}`;
    const detail = `${v.by} verdict ${v.category}${v.family ? `/${v.family}` : ''} by ${v.producer}${v.note ? `: ${v.note}` : ''}`;
    out.push({
      id: evidenceId(subject, producer, '1', v.category, v.family, detail),
      subject,
      category: v.category,
      family: v.family,
      grade: v.by === VerdictBy.Model ? EvidenceGrade.Weak : EvidenceGrade.Definite,
      source: v.by === VerdictBy.Human ? EvidenceSource.Human : v.by === VerdictBy.Image ? EvidenceSource.KnowledgeBase : EvidenceSource.Model,
      producer,
      producerVersion: '1',
      detail,
      observedAt,
      explainsProcess: v.explainsProcess,
    });
  }
  return out;
}

/** A non-model verdict that explains the process settles it (a benign one without leaving a finding). */
export function decidedByVerdict(verdicts: ReadonlyMap<string, BinaryVerdict>, exeSha256: string | null): boolean {
  if (exeSha256 === null) return false;
  const v = verdicts.get(exeSha256);
  return v !== undefined && v.by !== VerdictBy.Model && v.explainsProcess;
}
