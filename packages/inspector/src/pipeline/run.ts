import type { InspectionSnapshot } from '@nyabase/common';
import type { BinaryVerdict } from '../kb/verdicts.js';
import type { LoadedKb } from '../kb/load.js';
import type { Evidence } from '../model/evidence.js';
import type { BinaryFacts } from '../model/facts.js';
import type { AttributionProvider } from '../model/subjects.js';
import { evaluateSignatures } from './evaluate.js';
import { extract, type Extraction } from './extract.js';
import { fuse, type FuseResult } from './fuse.js';
import { verdictEvidence } from './verdict-evidence.js';
import { buildReport, type Report } from './report.js';

export interface PipelineResult {
  extraction: Extraction;
  evidence: Evidence[];
  fused: FuseResult;
  report: Report;
}

export interface PipelineInput {
  snapshot: InspectionSnapshot;
  loaded: LoadedKb;
  provider: AttributionProvider;
  binaryFacts?: ReadonlyMap<string, BinaryFacts>;
  now?: Date;
  /** Evidence from outside the rules (model investigation, human verdicts). */
  extraEvidence?: Evidence[];
  /** Binary verdict store (resolved): turned into evidence, and decides the processes it explains. */
  verdicts?: ReadonlyMap<string, BinaryVerdict>;
}

/** snapshot (+ binary facts) → facts → evidence → findings → report. Deterministic given `now`. */
export function runPipeline(input: PipelineInput): PipelineResult {
  const now = input.now ?? new Date();
  const extraction = extract(input.snapshot, input.provider, input.binaryFacts);
  const evidence = [
    ...evaluateSignatures(input.loaded, extraction, input.snapshot.takenAt),
    ...(input.verdicts ? verdictEvidence(input.verdicts, extraction, input.snapshot.takenAt) : []),
    ...(input.extraEvidence ?? []),
  ];
  const fused = fuse(extraction, evidence, input.loaded);
  const report = buildReport({ loaded: input.loaded, extraction, evidence, fused, host: input.snapshot.host, verdicts: input.verdicts, takenAt: input.snapshot.takenAt, now });
  return { extraction, evidence, fused, report };
}
