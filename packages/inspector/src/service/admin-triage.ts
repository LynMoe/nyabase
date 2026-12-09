import type { InspectionBinaryTriageDto, InspectionTriageStatus } from '@nyabase/common';
import type { HostEvaluation } from '../store/db.js';
import type { LiveTriageEntry, TriageContext } from '../store/triage.js';
import { TriageStatus, type TriageFlag } from '../pipeline/triage-types.js';
import type { AdminDeps } from './admin-deps.js';
import type { InventoryView } from './admin-dto.js';

/** Keeps the DTO bounded however many hosts run the binary. */
const MAX_FLAGS = 16;

export function triageContext(deps: Pick<AdminDeps, 'autoModel' | 'now'>): TriageContext {
  return { autoModel: deps.autoModel ?? null, now: (deps.now ?? (() => new Date()))() };
}

const flagOrder = (a: TriageFlag, b: TriageFlag): number => (a.workload === null ? 0 : 1) - (b.workload === null ? 0 : 1) || (a.workload ?? '').localeCompare(b.workload ?? '') || a.kind.localeCompare(b.kind);

export function emptyTriage(): InspectionBinaryTriageDto {
  return { status: null, claim: null, profile: null, clues: [], flags: [], flaggedWorkloads: [] };
}

/**
 * The triage of one binary merged over the live hosts' entries: a flagged entry wins (its claim, profile and clues are shown),
 * otherwise the first one with a claim; flags and flagged workloads are the union, binary-level flags first, capped.
 */
export function mergeTriage(status: InspectionTriageStatus | null, entries: readonly LiveTriageEntry[], view: InventoryView): InspectionBinaryTriageDto {
  const main = entries.find((e) => e.status === TriageStatus.Flagged) ?? entries.find((e) => e.claim !== null) ?? entries[0];
  if (!main) return { ...emptyTriage(), status };
  const seen = new Set<string>();
  const flags: TriageFlag[] = [];
  for (const flag of entries.flatMap((e) => e.flags).sort(flagOrder)) {
    const id = `${flag.kind}|${flag.workload ?? ''}|${flag.detail}`;
    if (seen.has(id)) continue;
    seen.add(id);
    flags.push(flag);
  }
  const workloads = [...new Set(entries.flatMap((e) => e.flaggedWorkloads))].sort();
  return {
    status,
    claim: main.claim,
    profile: main.profile,
    clues: main.clues,
    flags: flags.slice(0, MAX_FLAGS).map((f) => ({ kind: f.kind, workload: f.workload === null ? null : view.ref(f.workload), detail: f.detail })),
    flaggedWorkloads: workloads.slice(0, MAX_FLAGS).map((w) => view.ref(w)),
  };
}

export interface GroupTriageCounts {
  needed: number;
  auto: number;
}

/**
 * Non-plain groups (interpreter scripts, processes without an exe hash) across the live evaluations, counted per distinct group key:
 * flagged anywhere or unclaimed (nothing can look at them) = needed, otherwise auto. An evaluation without triage (written before
 * iteration 3) is skipped until the host's next snapshot, as for plain binaries (store/triage.ts).
 */
export function otherGroupCounts(evaluations: readonly (HostEvaluation | null)[], isPlain: (key: string) => boolean): GroupTriageCounts {
  const status = new Map<string, 'needed' | 'auto'>();
  const put = (key: string, value: 'needed' | 'auto'): void => {
    if (value === 'needed' || !status.has(key)) status.set(key, value);
  };
  for (const evaluation of evaluations) {
    if (!evaluation?.triage) continue;
    for (const entry of evaluation.triage) if (!isPlain(entry.key)) put(entry.key, entry.status === TriageStatus.Auto ? 'auto' : 'needed');
  }
  let needed = 0;
  for (const value of status.values()) if (value === 'needed') needed += 1;
  return { needed, auto: status.size - needed };
}
