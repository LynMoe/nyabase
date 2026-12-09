import type { LoadedKb } from '../kb/load.js';
import { EvidenceSource, isIdentityBacked, type Evidence } from '../model/evidence.js';
import type { ProcessFacts } from '../model/facts.js';
import { SubjectKind, processKey } from '../model/subjects.js';
import { endpointKey } from './evaluate.js';

/*
 * Evidence as triage reads it. Triage never changes findings: it only looks at the raw evidence (before
 * fusion caps and voiding) for two things: prohibited-category evidence of any grade from any source but the
 * model (a red flag), and allowed-category evidence from names / paths (a clue about what the program claims
 * to be, never identity), plus evidence of `claim: true` signatures on the binary (content claims: the binary's own content says what it is).
 */

export interface EvidenceIndex {
  /** Prohibited evidence on the process, its binary subject or an endpoint it is connected to (non-model, any grade). */
  prohibitedFor(p: ProcessFacts): Evidence[];
  /** Allowed-category evidence from names / paths on the process or its binary subject (not identity-backed, not endpoint intelligence). */
  clueFor(p: ProcessFacts): Evidence[];
  /** Content claims on the process's binary: allowed-category evidence from a `claim: true` signature that read only the binary's content. */
  contentFor(p: ProcessFacts): Evidence[];
}

const MAX_HITS = 8;

export function buildEvidenceIndex(evidence: readonly Evidence[], loaded: Pick<LoadedKb, 'categories' | 'signatures'> | undefined): EvidenceIndex {
  const bySubject = new Map<string, Evidence[]>();
  for (const e of evidence) {
    const key = `${e.subject.kind}\0${e.subject.key}`;
    const list = bySubject.get(key);
    if (list) list.push(e);
    else bySubject.set(key, [e]);
  }
  const at = (kind: string, key: string): Evidence[] => bySubject.get(`${kind}\0${key}`) ?? [];
  const allowedOf = (category: string): boolean | undefined => loaded?.categories.get(category)?.allowed;
  // Re-checked here (kb-check rejects the same): a claim signature must be a binary / yara one of an allowed category, whatever the stored KB says.
  const isContent = (e: Evidence): boolean => {
    const signature = loaded?.signatures.get(e.producer);
    return e.subject.kind === SubjectKind.Binary && signature?.claim === true && (signature.kind === 'binary' || signature.kind === 'yara') && allowedOf(e.category) === true;
  };
  return {
    prohibitedFor(p) {
      const subjects: Evidence[] = [...at(SubjectKind.Process, processKey(p.workload, p.pid, p.startTicks))];
      if (p.exeSha256 !== null) subjects.push(...at(SubjectKind.Binary, p.exeSha256));
      for (const key of new Set(p.remotes.map((r) => endpointKey(r.protocol, r.address, r.port)))) subjects.push(...at(SubjectKind.Endpoint, key));
      const seen = new Set<string>();
      const out: Evidence[] = [];
      for (const e of subjects) {
        if (e.source === EvidenceSource.Model || allowedOf(e.category) !== false || seen.has(e.id)) continue;
        seen.add(e.id);
        out.push(e);
        if (out.length >= MAX_HITS) break;
      }
      return out;
    },
    clueFor(p) {
      const subjects: Evidence[] = [...at(SubjectKind.Process, processKey(p.workload, p.pid, p.startTicks))];
      if (p.exeSha256 !== null) subjects.push(...at(SubjectKind.Binary, p.exeSha256));
      return subjects.filter((e) => e.source !== EvidenceSource.Model && !isIdentityBacked(e) && allowedOf(e.category) === true && !isContent(e));
    },
    contentFor(p) {
      return p.exeSha256 === null ? [] : at(SubjectKind.Binary, p.exeSha256).filter(isContent);
    },
  };
}
