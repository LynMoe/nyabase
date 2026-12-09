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
  /** One heuristic, or the model alone. The most an allowed category gets without content identity. */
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
  /**
   * False for a verdict on an interpreter / shell / runtime / argv-driven tool: it decides the
   * binary, not the processes running it (fuse.ts keeps it off the process subjects). Absent = true.
   */
  explainsProcess?: boolean;
}

/** Producer prefix of evidence that comes from the binary verdict store (`verdict:<by>:<producer>`). */
export const VERDICT_PRODUCER_PREFIX = 'verdict:';

/**
 * Content identity: an adjudicated sha256 from a person (source `human`) or from the platform's
 * image manifests (source `kb`, producer `verdict:…`). Names, paths, argv, Go module paths and
 * traffic are all chosen by the workload's user, so only identity may vouch for an allowed category.
 * Other `kb` evidence (endpoint intelligence) is not identity.
 */
export function isIdentityBacked(e: Pick<Evidence, 'source' | 'producer'>): boolean {
  return e.source === EvidenceSource.Human || (e.source === EvidenceSource.KnowledgeBase && e.producer.startsWith(VERDICT_PRODUCER_PREFIX));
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
