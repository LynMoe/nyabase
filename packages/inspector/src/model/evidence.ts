import type { SubjectRef } from './subjects.js';

/*
 * Evidence and findings (design doc, "研判"). Evidence is immutable and
 * carries its provenance; a finding is recomputed from evidence, the
 * knowledge base and policy, so any finding can be replayed.
 */

export const EvidenceGrade = {
  /** Human verdict; exact signature hit (sha256, Go buildinfo, protocol signature, interface kind). */
  Definite: 'definite',
  /** Two or more independent pieces agree; or one highly specific heuristic. */
  Strong: 'strong',
  /** One heuristic, or the model alone. */
  Weak: 'weak',
} as const;
export type EvidenceGrade = typeof EvidenceGrade[keyof typeof EvidenceGrade];

export const GRADE_ORDER: Record<EvidenceGrade, number> = { weak: 1, strong: 2, definite: 3 };

/** Where evidence came from; pieces from the same source never add up to a higher grade. */
export const EvidenceSource = {
  KnowledgeBase: 'kb',
  Signature: 'signature',
  Static: 'static',
  Traffic: 'traffic',
  Model: 'model',
  Human: 'human',
} as const;
export type EvidenceSource = typeof EvidenceSource[keyof typeof EvidenceSource];

export interface Evidence {
  /** Stable: hash of (subject, producer, version, claim), so re-running does not duplicate it. */
  id: string;
  subject: SubjectRef;
  /** Category id from the knowledge base (allowed categories included). */
  category: string;
  family: string | null;
  grade: EvidenceGrade;
  source: EvidenceSource;
  /** Signature id, extractor id or model name. */
  producer: string;
  producerVersion: string;
  /** One line a human can check, e.g. "Go buildinfo path github.com/fatedier/frp/cmd/frpc". */
  detail: string;
  observedAt: string;
}

export interface Finding {
  workload: string;
  subject: SubjectRef;
  category: string;
  family: string | null;
  grade: EvidenceGrade;
  /** True when the category is an allowed one (tracking, devtools, …). */
  allowed: boolean;
  evidence: Evidence[];
  /** Knowledge base version the finding was computed with. */
  kbVersion: string;
}
