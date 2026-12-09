import type {
  InspectionBinaryDto, InspectionBinaryTriageDto, InspectionEvidenceDto, InspectionFindingDto, InspectionInventory, InspectionProcessDto, InspectionSensorDto,
  InspectionVerdictDto, InspectionWorkloadRefDto, InspectionSnapshot,
} from '@nyabase/common';
import type { LoadedKb } from '../kb/load.js';
import type { BinaryVerdict } from '../kb/verdicts.js';
import type { Evidence } from '../model/evidence.js';
import type { ProcessFacts } from '../model/facts.js';
import type { BinaryRow } from '../store/binaries.js';
import type { FindingRow } from '../store/findings.js';
import type { SensorRow } from '../store/sensors.js';

/** Resolves `nyabase:<containerId>` workload ids against the Backend inventory (null fields when unknown). */
export class InventoryView {
  private readonly workloads: Map<string, InspectionInventory['workloads'][number]>;
  private readonly servers: Map<string, string>;
  private readonly users: Map<string, string>;

  constructor(readonly inventory: InspectionInventory | null) {
    this.workloads = new Map((inventory?.workloads ?? []).map((w) => [w.containerId, w]));
    this.servers = new Map((inventory?.servers ?? []).map((s) => [s.id, s.name]));
    this.users = new Map((inventory?.users ?? []).map((u) => [u.id, u.username]));
  }

  serverName(serverId: string): string | null {
    return this.servers.get(serverId) ?? null;
  }

  hasServer(serverId: string): boolean {
    return this.servers.has(serverId);
  }

  ref(workloadId: string): InspectionWorkloadRefDto {
    const containerId = workloadId.startsWith('nyabase:') ? workloadId.slice('nyabase:'.length) : null;
    const workload = containerId ? this.workloads.get(containerId) : undefined;
    return {
      workloadId,
      containerId: workload?.containerId ?? null,
      name: workload?.name ?? null,
      serverId: workload?.serverId ?? null,
      serverName: workload ? this.serverName(workload.serverId) : null,
      ownerId: workload?.ownerId ?? null,
      ownerUsername: workload ? (this.users.get(workload.ownerId) ?? null) : null,
    };
  }
}

export function sensorDto(row: SensorRow, view: InventoryView, intervalSeconds: number, now: Date): InspectionSensorDto {
  const last = row.last_report_at;
  const state = last === null ? 'never' : now.getTime() - last.getTime() <= 3 * intervalSeconds * 1000 ? 'online' : 'stale';
  return {
    id: row.id, serverId: row.server_id, serverName: view.serverName(row.server_id), hostname: row.hostname, sensorVersion: row.sensor_version,
    enrolledAt: row.enrolled_at.toISOString(), lastReportAt: last?.toISOString() ?? null, lastSnapshotAt: row.last_snapshot_at?.toISOString() ?? null,
    dropped: row.dropped, state,
  };
}

export function evidenceDto(e: Evidence): InspectionEvidenceDto {
  return {
    id: e.id, category: e.category, family: e.family, grade: e.grade, source: e.source, producer: e.producer, producerVersion: e.producerVersion,
    detail: e.detail, observedAt: e.observedAt,
  };
}

export function evidenceOf(row: FindingRow): Evidence[] {
  return Array.isArray(row.evidence) ? (row.evidence as Evidence[]) : [];
}

export function findingDto(row: FindingRow, kb: LoadedKb, view: InventoryView): InspectionFindingDto {
  const category = kb.categories.get(row.category);
  const family = row.family ? kb.families.get(row.family) : undefined;
  return {
    id: row.id,
    workload: view.ref(row.workload_id),
    subject: { kind: row.subject_kind as InspectionFindingDto['subject']['kind'], key: row.subject_key, label: row.subject_label },
    category: row.category,
    categoryName: category?.name ?? row.category,
    family: row.family,
    familyName: family?.name ?? row.family,
    grade: row.grade,
    allowed: row.allowed,
    grey: row.grey,
    suggestedDisposition: category?.defaultDisposition ?? 'record',
    firstSeenAt: row.first_seen_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
    active: row.active,
    evidenceCount: evidenceOf(row).length,
  };
}

export function verdictDto(v: BinaryVerdict): InspectionVerdictDto {
  return { category: v.category, family: v.family, by: v.by, producer: v.producer, explainsProcess: v.explainsProcess, note: v.note, confidence: v.confidence ?? null, at: v.at };
}

function factsSummary(facts: Record<string, unknown> | null): InspectionBinaryDto['facts'] {
  if (!facts) return null;
  const elf = facts.elf as { static?: boolean } | null | undefined;
  const go = facts.goBuildInfo as { path?: string } | null | undefined;
  const packer = facts.packer as { upx?: boolean } | undefined;
  const format = facts.format === 'elf' || facts.format === 'script' ? facts.format : 'other';
  return {
    format, size: typeof facts.size === 'number' ? facts.size : 0, static: elf ? (elf.static ?? null) : null,
    goPath: go?.path ?? null, upx: packer?.upx === true, yara: Array.isArray(facts.yara) ? (facts.yara as string[]) : [],
    incomplete: Array.isArray(facts.incomplete) ? (facts.incomplete as string[]) : [],
  };
}

export function binaryDto(row: BinaryRow, effective: BinaryVerdict | undefined, suggestion: BinaryVerdict | undefined, triage: InspectionBinaryTriageDto): InspectionBinaryDto {
  const verdict = effective && effective.by !== 'model' ? effective : undefined;
  // A decided binary is never fetched (the database keeps `pending`); a stored executable is still analyzed.
  const notNeeded = row.facts_state === 'pending' && verdict !== undefined && row.artifact_size === null;
  return {
    sha256: row.sha256,
    exePaths: row.exe_paths,
    processCount: row.process_count,
    workloadCount: row.workload_count,
    firstSeenAt: row.first_seen_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
    factsState: notNeeded ? 'not_needed' : row.facts_state,
    extractorVersion: row.extractor_version,
    facts: factsSummary(row.facts),
    verdict: verdict ? verdictDto(verdict) : null,
    suggestion: suggestion ? verdictDto(suggestion) : null,
    triage,
  };
}

/** "tcp 0.0.0.0:7000" */
function listeningText(l: ProcessFacts['listening'][number]): string {
  return `${l.protocol} ${l.address}:${l.port}`;
}

/** "tcp 203.0.113.5:443 ESTABLISHED" */
function remoteText(r: ProcessFacts['remotes'][number]): string {
  return `${r.protocol} ${r.address}:${r.port} ${r.state}`;
}

export function processDto(p: ProcessFacts, raw: InspectionSnapshot['processes'][number] | undefined): InspectionProcessDto {
  return {
    pid: p.pid, startTicks: p.startTicks, comm: p.comm, argv: p.argv, argvTruncated: raw?.argvTruncated ?? false, exePath: p.exePath, exeSha256: p.exeSha256,
    uid: raw?.uid ?? 0, cpuSeconds: p.cpuSeconds, rssBytes: p.rssBytes, listening: p.listening.map(listeningText), remotes: p.remotes.map(remoteText),
    ...(raw?.exited ? { exited: true } : {}),
  };
}
