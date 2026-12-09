import {
  INSPECTION_BINARY_RUNNING_FILTERS, INSPECTION_BINARY_TRIAGE_FILTERS, INSPECTION_BINARY_STATE_FILTERS, INSPECTION_PAGE_DEFAULT_LIMIT, INSPECTION_PAGE_MAX_LIMIT, zInspectionSnapshot,
  type InspectionBinaryDetailDto, type InspectionBinaryDto, type InspectionBinaryRunningFilter, type InspectionBinaryTriageFilter, type InspectionBinaryStateFilter, type InspectionFindingDetailDto, type InspectionKbDto,
  type InspectionOverviewDto, type InspectionPage, type InspectionProcessDto, type InspectionSnapshot, type InspectionWorkloadRefDto,
} from '@nyabase/common';
import { NyabaseAttribution } from '../attribution/nyabase.js';
import { extract } from '../pipeline/extract.js';
import type { ProcessFacts } from '../model/facts.js';
import type { BinaryRow } from '../store/binaries.js';
import type { HostEvaluation } from '../store/db.js';
import { liveSnapshots } from '../store/sensors.js';
import type { FindingFilter, FindingRow } from '../store/findings.js';
import type { AdminDeps } from './admin-deps.js';
import { InventoryView, binaryDto, evidenceDto, evidenceOf, findingDto, processDto, sensorDto } from './admin-dto.js';
import { attributionInventory } from './processing.js';
import { TriageStore } from '../store/triage.js';
import { mergeTriage, otherGroupCounts, triageContext } from './admin-triage.js';
import { HttpError } from './http-util.js';

const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f-]{36}$/;
const GRADES = ['definite', 'strong', 'weak'] as const;
const MAX_REPRESENTATIVES = 5;

export function pageLimit(query: Record<string, string>): number {
  const raw = query.limit;
  if (raw === undefined) return INSPECTION_PAGE_DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > INSPECTION_PAGE_MAX_LIMIT) throw new HttpError(400, 'INVALID_QUERY', `limit must be 1..${INSPECTION_PAGE_MAX_LIMIT}`);
  return n;
}

export function requireSha(text: string): string {
  if (!SHA256.test(text)) throw new HttpError(400, 'INVALID_REQUEST', 'not a sha256');
  return text;
}

async function view(deps: AdminDeps): Promise<InventoryView> {
  return new InventoryView((await deps.inventory.load())?.inventory ?? null);
}

async function binaryDtos(deps: AdminDeps, rows: BinaryRow[]): Promise<InspectionBinaryDto[]> {
  const shas = rows.map((r) => r.sha256);
  const triage = new TriageStore(deps.db);
  const [effective, suggestions, statuses, entries, v] = await Promise.all([
    deps.verdicts.effective(shas), deps.verdicts.latestModelFor(shas), triage.statusFor(shas, triageContext(deps)), triage.entriesFor(shas), view(deps),
  ]);
  return rows.map((r) => binaryDto(r, effective.get(r.sha256), suggestions.get(r.sha256), mergeTriage(statuses.get(r.sha256) ?? null, entries.get(r.sha256) ?? [], v)));
}

export async function binaryDtoOf(deps: AdminDeps, sha256: string): Promise<InspectionBinaryDto | null> {
  const row = await deps.binaries.get(sha256);
  return row ? (await binaryDtos(deps, [row]))[0] ?? null : null;
}

export async function overview(deps: AdminDeps): Promise<InspectionOverviewDto> {
  const now = (deps.now ?? (() => new Date()))();
  const inventory = await deps.inventory.load();
  const v = new InventoryView(inventory?.inventory ?? null);
  const [sensors, counts, hosts, pending, plain, artifactTotals, archive] = await Promise.all([
    deps.sensors.list(), deps.findings.activeCounts(), liveSnapshots(deps.db).select('host_snapshots.evaluation').execute(), deps.requests.pendingCount(),
    new TriageStore(deps.db).counts(triageContext(deps)), deps.binaries.artifactTotals(),
    deps.archive ? deps.archive.stats().catch(() => null) : Promise.resolve(null),
  ]);
  let workloads = 0;
  let processes = 0;
  const evaluations = hosts.map((h) => h.evaluation as HostEvaluation | null);
  for (const evaluation of evaluations) {
    if (!evaluation) continue;
    workloads += evaluation.counts.workloads;
    processes += evaluation.counts.processes;
  }
  const scripts = otherGroupCounts(evaluations, (key) => SHA256.test(key));
  return {
    mode: 'shadow',
    kbVersion: deps.kb.kb.version,
    inventoryAt: inventory?.receivedAt.toISOString() ?? null,
    sensors: sensors.map((s) => sensorDto(s, v, deps.intervalSeconds, now)),
    counts: {
      workloads, processes, activeFindings: counts.byGrade, prohibitedByCategory: counts.prohibitedByCategory, undecidedBinaries: plain.needed, undecidedOtherGroups: scripts.needed, artifactsPending: pending,
      triage: { needed: plain.needed, awaiting: plain.awaiting, auto: plain.auto, neededScripts: scripts.needed, awaitingScripts: 0, autoScripts: scripts.auto },
    },
    storage: { archiveBytes: archive?.totalBytes ?? 0, archiveOldestDay: archive?.oldestDay ?? null, artifactsBytes: artifactTotals.stored, artifactsOriginalBytes: artifactTotals.original },
  };
}

export async function listSensors(deps: AdminDeps): Promise<unknown> {
  const now = (deps.now ?? (() => new Date()))();
  const v = await view(deps);
  return (await deps.sensors.list()).map((s) => sensorDto(s, v, deps.intervalSeconds, now));
}

export async function listFindings(deps: AdminDeps, query: Record<string, string>): Promise<InspectionPage<unknown>> {
  const filter: FindingFilter = {};
  if (query.active !== undefined) {
    if (query.active !== 'true' && query.active !== 'false') throw new HttpError(400, 'INVALID_QUERY', 'active must be true or false');
    filter.active = query.active === 'true';
  }
  if (query.allowed !== undefined) {
    if (query.allowed !== 'true' && query.allowed !== 'false') throw new HttpError(400, 'INVALID_QUERY', 'allowed must be true or false');
    filter.allowed = query.allowed === 'true';
  }
  if (query.grade !== undefined) {
    if (!(GRADES as readonly string[]).includes(query.grade)) throw new HttpError(400, 'INVALID_QUERY', 'grade must be definite, strong or weak');
    filter.grade = query.grade as FindingFilter['grade'];
  }
  if (query.category !== undefined) filter.category = query.category;
  if (query.containerId !== undefined) {
    if (!UUID.test(query.containerId)) throw new HttpError(400, 'INVALID_QUERY', 'containerId must be a uuid');
    filter.workloadId = `nyabase:${query.containerId}`;
  }
  const v = await view(deps);
  if (query.q !== undefined && query.q.trim() !== '') {
    const needle = query.q.trim().toLowerCase();
    const ids: string[] = [];
    for (const w of v.inventory?.workloads ?? []) {
      const ref = v.ref(`nyabase:${w.containerId}`);
      if (ref.name?.toLowerCase().includes(needle) || ref.ownerUsername?.toLowerCase().includes(needle)) ids.push(ref.workloadId);
    }
    filter.workloadIds = ids;
  }
  const limit = pageLimit(query);
  const page = await pageOrBadCursor(() => deps.findings.page(filter, limit, query.cursor));
  return { items: page.rows.map((r) => findingDto(r, deps.kb, v)), nextCursor: page.nextCursor };
}

async function pageOrBadCursor<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof Error && error.message === 'invalid cursor') throw new HttpError(400, 'INVALID_QUERY', 'invalid cursor');
    throw error;
  }
}

export async function listBinaries(deps: AdminDeps, query: Record<string, string>): Promise<InspectionPage<InspectionBinaryDto>> {
  const state = (query.state ?? 'all') as InspectionBinaryStateFilter;
  if (!INSPECTION_BINARY_STATE_FILTERS.includes(state)) throw new HttpError(400, 'INVALID_QUERY', 'state must be undecided, decided or all');
  const running = (query.running ?? (state === 'undecided' && query.triage === undefined ? 'true' : 'all')) as InspectionBinaryRunningFilter;
  if (!INSPECTION_BINARY_RUNNING_FILTERS.includes(running)) throw new HttpError(400, 'INVALID_QUERY', 'running must be true, false or all');
  const triage = (query.triage ?? 'all') as InspectionBinaryTriageFilter;
  if (!INSPECTION_BINARY_TRIAGE_FILTERS.includes(triage)) throw new HttpError(400, 'INVALID_QUERY', 'triage must be needed, awaiting, auto or all');
  const limit = pageLimit(query);
  const ctx = triageContext(deps);
  // A triage scope is about binaries in a live host's latest evaluation: it replaces the `running` default. Without one, `state=undecided`
  // (no verdict) splits into the needed ones (`running=true`, the default) and the rest (`running=false`): together exactly `running=all`.
  // A flagged binary that a verdict decides is needed too, but it is listed only by `triage=needed` (the admin page's default).
  let filter: Parameters<typeof deps.binaries.page>[0] = { limit };
  if (triage !== 'all') {
    filter = { ...filter, ...(state === 'all' ? {} : { decided: state }), triage: { status: triage, ctx } };
  } else if (state === 'undecided' && running !== 'all') {
    filter = { ...filter, decided: 'undecided', triage: { status: running === 'true' ? 'needed' : 'not-needed', ctx } };
  } else {
    filter = { ...filter, ...(state === 'all' ? {} : { decided: state }), ...(running === 'all' ? {} : { running: running === 'true' }) };
  }
  const page = await pageOrBadCursor(() => deps.binaries.page({ ...filter, ...(query.cursor ? { cursor: query.cursor } : {}) }));
  return { items: await binaryDtos(deps, page.rows), nextCursor: page.nextCursor };
}

/** The host's latest snapshot run through attribution (processes of its workloads). */
async function hostProcesses(deps: AdminDeps, serverId: string, v: InventoryView): Promise<{ processes: ProcessFacts[]; raw: InspectionSnapshot['processes'] } | null> {
  const row = await liveSnapshots(deps.db).select('host_snapshots.snapshot').where('host_snapshots.server_id', '=', serverId).executeTakeFirst();
  if (!row) return null;
  const snapshot = zInspectionSnapshot.parse(row.snapshot);
  const extraction = extract(snapshot, new NyabaseAttribution(attributionInventory(v.inventory)));
  return { processes: extraction.processes, raw: snapshot.processes };
}

function toDtos(list: ProcessFacts[], raw: InspectionSnapshot['processes']): InspectionProcessDto[] {
  const byKey = new Map(raw.map((p) => [`${p.pid}@${p.startTicks}`, p]));
  return list.map((p) => processDto(p, byKey.get(`${p.pid}@${p.startTicks}`)));
}

function subjectProcesses(row: FindingRow, processes: ProcessFacts[]): ProcessFacts[] {
  const inWorkload = processes.filter((p) => p.workload === row.workload_id);
  switch (row.subject_kind) {
    case 'process': return inWorkload.filter((p) => `${p.workload}/${p.pid}@${p.startTicks}` === row.subject_key);
    case 'binary': return inWorkload.filter((p) => p.exeSha256 === row.subject_key);
    case 'endpoint': return inWorkload.filter((p) => p.remotes.some((r) => r.address === row.subject_key));
    default: return [];
  }
}

export async function findingDetail(deps: AdminDeps, id: string): Promise<InspectionFindingDetailDto> {
  if (!UUID.test(id)) throw new HttpError(404, 'NOT_FOUND', 'no such finding');
  const row = await deps.findings.get(id);
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'no such finding');
  const v = await view(deps);
  const host = row.active ? await hostProcesses(deps, row.server_id, v) : null;
  const sha = row.subject_kind === 'binary' ? row.subject_key : null;
  const processes = host ? subjectProcesses(row, host.processes) : [];
  return {
    ...findingDto(row, deps.kb, v),
    evidence: evidenceOf(row).map(evidenceDto),
    processes: host ? toDtos(processes, host.raw) : [],
    binary: sha && SHA256.test(sha) ? await binaryDtoOf(deps, sha) : null,
  };
}

export async function binaryDetail(deps: AdminDeps, sha256: string): Promise<InspectionBinaryDetailDto> {
  const dto = await binaryDtoOf(deps, requireSha(sha256));
  if (!dto) throw new HttpError(404, 'NOT_FOUND', 'no such binary');
  const row = await deps.binaries.get(sha256);
  const v = await view(deps);
  const workloads = new Map<string, InspectionWorkloadRefDto>();
  const processes: InspectionBinaryDetailDto['processes'] = [];
  for (const serverId of await deps.binaries.hostsRunning(sha256)) {
    const host = await hostProcesses(deps, serverId, v);
    if (!host) continue;
    const running = host.processes.filter((p) => p.exeSha256 === sha256);
    const dtos = toDtos(running, host.raw);
    running.forEach((p, i) => {
      const ref = v.ref(p.workload);
      workloads.set(p.workload, ref);
      if (processes.length < MAX_REPRESENTATIVES) processes.push({ ...(dtos[i] as InspectionProcessDto), workload: ref });
    });
  }
  return { ...dto, factsJson: row?.facts ?? null, workloads: [...workloads.values()], processes };
}

export function knowledgeBase(deps: AdminDeps): InspectionKbDto {
  const { kb } = deps.kb;
  return {
    version: kb.version,
    categories: kb.categories.map((c) => ({ id: c.id, name: c.name, allowed: c.allowed, grey: c.grey, defaultDisposition: c.defaultDisposition, description: c.description })),
    families: kb.families.map((f) => ({ id: f.id, category: f.category, name: f.name, aliases: f.aliases })),
    signatureCount: kb.signatures.length,
    endpointCount: kb.endpoints.length,
  };
}

