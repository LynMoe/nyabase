import { describe, expect, it } from 'vitest';
import { defaultKbDir } from '../kb/default-dir.js';
import { loadKb } from '../kb/load.js';
import { EvidenceSource, type Evidence, type EvidenceGrade } from '../model/evidence.js';
import { SubjectKind, processKey } from '../model/subjects.js';
import { DEFAULT_PROCESS } from '../kb/check.js';
import type { Extraction } from './extract.js';
import { fuse, gradeOf } from './fuse.js';

const loaded = loadKb(defaultKbDir());
const process = { ...DEFAULT_PROCESS, pid: 7, exeSha256: 'a'.repeat(64) };
const subject = { kind: SubjectKind.Process, key: processKey(process.workload, 7, process.startTicks) };
const extraction: Extraction = { workloads: [], processes: [process], netns: [], endpoints: [], binaries: new Map(), missingFacts: [], hostProcesses: 0 };

let n = 0;
function ev(category: string, grade: EvidenceGrade, source: Evidence['source'], extra: Partial<Evidence> = {}): Evidence {
  n += 1;
  return { id: `e${n}`, subject, category, family: null, grade, source, producer: `p${n}`, producerVersion: '1', detail: 'd', observedAt: 't', ...extra };
}
const only = (evidence: Evidence[], category: string) => fuse(extraction, evidence, loaded).findings.find((f) => f.category === category);

describe('fusion', () => {
  it('pieces from the same source never add up', () => {
    const f = only([ev('tunnel', 'weak', EvidenceSource.Signature), ev('tunnel', 'weak', EvidenceSource.Signature), ev('tunnel', 'weak', EvidenceSource.Signature)], 'tunnel');
    expect(f?.grade).toBe('weak');
    expect(f?.evidence).toHaveLength(3);
  });
  it('two weak pieces from different sources make strong', () => {
    expect(only([ev('tunnel', 'weak', EvidenceSource.Signature), ev('tunnel', 'weak', EvidenceSource.Traffic)], 'tunnel')?.grade).toBe('strong');
  });
  it('definite and strong grades win, in any combination', () => {
    expect(only([ev('mining', 'weak', EvidenceSource.Signature), ev('mining', 'definite', EvidenceSource.Static)], 'mining')?.grade).toBe('definite');
    expect(only([ev('mining', 'strong', EvidenceSource.Signature), ev('mining', 'strong', EvidenceSource.Static)], 'mining')?.grade).toBe('strong');
    expect(gradeOf([])).toBe('weak');
  });
  it('findings are per category and take the family of the best evidence', () => {
    const { findings } = fuse(extraction, [
      ev('tunnel', 'weak', EvidenceSource.Signature, { family: 'ngrok' }),
      ev('tunnel', 'strong', EvidenceSource.Static, { family: 'frp' }),
      ev('mining', 'weak', EvidenceSource.Signature),
    ], loaded);
    expect(findings.map((f) => [f.category, f.family])).toEqual([['tunnel', 'frp'], ['mining', null]]);
  });
  const identity = (category: string, extra: Partial<Evidence> = {}) =>
    ev(category, 'definite', EvidenceSource.KnowledgeBase, { producer: 'verdict:image:ubuntu', ...extra });

  it('identity-backed evidence of an allowed category voids weak evidence of other categories', () => {
    const wandb = identity('tracking', { family: 'wandb' });
    const { findings, voided } = fuse(extraction, [wandb, ev('proxy_client', 'weak', EvidenceSource.Traffic), ev('tunnel', 'weak', EvidenceSource.Signature), ev('mining', 'strong', EvidenceSource.Static)], loaded);
    expect(findings.map((f) => f.category).sort()).toEqual(['mining', 'tracking']);
    expect(voided.map((v) => v.evidence.category).sort()).toEqual(['proxy_client', 'tunnel']);
    expect(voided[0]?.by).toEqual(['tracking']);
    expect(only([ev('tracking', 'definite', EvidenceSource.Human), ev('tunnel', 'weak', EvidenceSource.Signature)], 'tunnel')).toBeUndefined();
  });
  it('names do not buy an explanation: allowed evidence without identity is capped at weak and voids nothing', () => {
    const renamed = [
      ev('devtools', 'strong', EvidenceSource.Signature),
      ev('devtools', 'definite', EvidenceSource.Static),
      ev('devtools', 'strong', EvidenceSource.KnowledgeBase, { producer: 'kb-endpoint:wandb.ai' }),
      ev('mining', 'weak', EvidenceSource.Traffic),
    ];
    const { findings, voided } = fuse(extraction, renamed, loaded);
    expect(voided).toEqual([]);
    expect(findings.find((f) => f.category === 'devtools')?.grade).toBe('weak');
    expect(findings.find((f) => f.category === 'mining')?.grade).toBe('weak');
  });
  it('allowed categories never combine weak pieces from different sources into strong', () => {
    const two = [ev('devtools', 'weak', EvidenceSource.Signature), ev('devtools', 'weak', EvidenceSource.Traffic), ev('tunnel', 'weak', EvidenceSource.Signature)];
    const { findings, voided } = fuse(extraction, two, loaded);
    expect(findings.find((f) => f.category === 'devtools')?.grade).toBe('weak');
    expect(voided).toEqual([]);
    expect(findings.find((f) => f.category === 'tunnel')?.grade).toBe('weak');
  });
  it('weak allowed evidence and grey categories do not void anything', () => {
    expect(only([ev('tracking', 'weak', EvidenceSource.Signature), ev('tunnel', 'weak', EvidenceSource.Signature)], 'tunnel')?.grade).toBe('weak');
    expect(only([identity('ide_tunnel'), ev('tunnel', 'weak', EvidenceSource.Signature)], 'tunnel')).toBeDefined();
  });
  it('model evidence is capped at weak, never combines and is not a second source', () => {
    const model = ev('mining', 'definite', EvidenceSource.Model);
    expect(only([model], 'mining')?.grade).toBe('weak');
    expect(only([model, ev('mining', 'weak', EvidenceSource.Signature)], 'mining')?.grade).toBe('weak');
    expect(only([model, ev('mining', 'weak', EvidenceSource.Static), ev('mining', 'weak', EvidenceSource.Model)], 'mining')?.grade).toBe('weak');
    expect(only([model, ev('mining', 'weak', EvidenceSource.Signature), ev('mining', 'weak', EvidenceSource.Traffic)], 'mining')?.grade).toBe('strong');
    expect(only([model, ev('mining', 'strong', EvidenceSource.Static)], 'mining')?.grade).toBe('strong');
    expect(only([model, ev('mining', 'definite', EvidenceSource.Static)], 'mining')?.grade).toBe('definite');
  });
  it('model evidence in an allowed category cannot void anything', () => {
    expect(only([ev('devtools', 'definite', EvidenceSource.Model), ev('tunnel', 'weak', EvidenceSource.Signature)], 'tunnel')).toBeDefined();
  });
  it('verdicts that do not explain processes stay on the binary and void nothing', () => {
    const sha = 'a'.repeat(64);
    const binary = { kind: SubjectKind.Binary, key: sha };
    const python = identity('devtools', { subject: binary, explainsProcess: false });
    const { findings } = fuse(extraction, [python, ev('tunnel', 'weak', EvidenceSource.Signature)], loaded);
    expect(findings.find((f) => f.category === 'tunnel')?.grade).toBe('weak');
    const onBinary = findings.find((f) => f.category === 'devtools')!;
    expect(onBinary.subject).toEqual(binary);
    expect(onBinary.grade).toBe('definite');
    expect(findings.filter((f) => f.subject.kind === SubjectKind.Process && f.category === 'devtools')).toEqual([]);
  });
  it('human verdicts are definite', () => {
    expect(only([ev('tor', 'definite', EvidenceSource.Human)], 'tor')?.grade).toBe('definite');
  });
  it('binary evidence applies to every process running the binary', () => {
    const second = { ...process, pid: 8 };
    const ex = { ...extraction, processes: [process, second] };
    const binaryEvidence = ev('mining', 'definite', EvidenceSource.Static, { subject: { kind: SubjectKind.Binary, key: 'a'.repeat(64) } });
    expect(fuse(ex, [binaryEvidence], loaded).findings).toHaveLength(2);
  });
});
