import { randomUUID } from 'node:crypto';
import { zInspectionSnapshot, type InspectionInventory, type InspectionSnapshot } from '@nyabase/common';
import { NyabaseAttribution, type InventoryEntry } from '../attribution/nyabase.js';
import type { LoadedKb } from '../kb/load.js';
import type { BinaryVerdict } from '../kb/verdicts.js';
import { subjectId } from '../model/subjects.js';
import { isInvestigableGroup } from '../pipeline/extract.js';
import { runPipelineBounded } from '../pipeline/run-bounded.js';
import type { PipelineResult } from '../pipeline/run.js';
import type { Db, HostEvaluation, HostTriageEntry } from '../store/db.js';
import { json } from '../store/db.js';
import type { BinaryStore, SeenBinary } from '../store/binaries.js';
import type { FindingStore, FindingUpsert } from '../store/findings.js';
import type { ArtifactRequestStore } from '../store/requests.js';
import { liveSnapshots, type SensorStore } from '../store/sensors.js';
import type { InventoryStore } from '../store/misc.js';
import type { VerdictStore } from '../store/verdicts.js';
import { TriageStore } from '../store/triage.js';
import { TriageStatus, DEFAULT_TRIAGE_MODEL_CONFIDENCE } from '../pipeline/triage-types.js';
import { errorText, type Log } from './log.js';
import { NO_ARCHIVE, type ScanArchiveSink } from './archive-sink.js';
import { requestArtifacts, type LiveExecutable } from './artifact-requests.js';
import { DEFAULT_INTERNAL_NETWORKS, peerDirectoryData } from '../pipeline/peer-directory.js';

/*
 * Processing: after each stored snapshot (and whenever facts or verdicts that affect a host change)
 * the existing rule pipeline runs over THAT host's latest snapshot with the stored facts and the
 * effective verdicts. Findings are upserted (first / last seen = observation time), the host's
 * findings that are absent from this evaluation become inactive, the binaries it runs are recorded,
 * and executables with no facts and no deciding verdict are queued as an artifact request (one
 * outstanding per sensor). Single-flight per host: a snapshot that arrives during an evaluation
 * marks the host dirty and is evaluated right after, so bursts coalesce.
 *
 * Evaluation windows: a report is merged into the host's pending window (durable, see store/sensors.ts) and the host is evaluated
 * when that window is `evaluation.intervalSeconds` old (one unref'd timer per host, re-armed after a restart from the stored
 * start time), when a boot change closes it, or on every report when the interval is 0. The evaluation reads the evaluated window
 * (`host_snapshots.snapshot`); facts / verdict changes re-run it at once. Artifact requests do not wait for the window: they run
 * on every report against the newest sample, where processes are still alive.
 */

export interface TriageSettings {
  modelConfidence: number;
  platformPeers: readonly string[];
  internalNetworks: readonly string[];
}

export const DEFAULT_TRIAGE_SETTINGS: TriageSettings = { modelConfidence: DEFAULT_TRIAGE_MODEL_CONFIDENCE, platformPeers: [], internalNetworks: DEFAULT_INTERNAL_NETWORKS };

export interface ProcessingDeps {
  db: Db;
  kb: LoadedKb;
  sensors: SensorStore;
  binaries: BinaryStore;
  findings: FindingStore;
  verdicts: VerdictStore;
  requests: ArtifactRequestStore;
  inventory: InventoryStore;
  log: Log;
  /** Executables above this size are not fetched. */
  maxArtifactBytes: number;
  /** Stop asking sensors for executables while the ones already stored and not yet analyzed exceed this (eviction never frees them). */
  maxStoredBytes?: number;
  /** An executable whose fetch failed or timed out is asked for again after this long. */
  retryAfterMs?: number;
  now?: () => Date;
  /** Triage settings (config `triage`); defaults when absent. */
  triage?: TriageSettings;
  /** Called after each evaluation with the sensor's pending request (the analyzer wakes on stored artifacts, not here). */
  onEvaluated?: (serverId: string) => void;
  /** Seconds between a host's evaluations (config `evaluation.intervalSeconds`); 0 = every report. Default 0. */
  evaluationIntervalSeconds?: number;
  /** Receives every report's snapshot and every stored evaluation (default: keeps nothing). */
  archive?: ScanArchiveSink;
}

/** One sensor report that carried a snapshot, after it was merged into the host's pending window. */
export interface ReportedSample {
  serverId: string;
  sensorId: string;
  snapshot: InspectionSnapshot;
  receivedAt: Date;
  flush: 'stored' | null;
  /** When the pending window started (null = none). */
  pendingSince: Date | null;
}

/**
 * One host's evaluation normally takes well under a second; past this the worker is terminated and
 * the host keeps its previous findings until the next snapshot (sensors report every minute, so a
 * longer deadline would let one hostile snapshot keep a core busy for good).
 */
const PIPELINE_TIMEOUT_MS = 20_000;

/** The attribution inventory (container id → name, owner username) from the Backend inventory. */
export function attributionInventory(inventory: InspectionInventory | null): Map<string, InventoryEntry> {
  const out = new Map<string, InventoryEntry>();
  if (!inventory) return out;
  const owners = new Map(inventory.users.map((u) => [u.id, u.username]));
  for (const w of inventory.workloads) out.set(w.containerId.toLowerCase(), { name: w.name, owner: owners.get(w.ownerId) ?? null });
  return out;
}

/** Everything a pipeline run over one host's snapshot needs, loaded from the database. */
export async function evaluateSnapshot(deps: Pick<ProcessingDeps, 'kb' | 'binaries' | 'verdicts' | 'inventory' | 'triage'>, snapshot: InspectionSnapshot, now: Date): Promise<{ result: PipelineResult; verdicts: Map<string, BinaryVerdict> }> {
  const shas = [...new Set(snapshot.processes.map((p) => p.exe?.sha256).filter((s): s is string => typeof s === 'string'))];
  const triage = deps.triage ?? DEFAULT_TRIAGE_SETTINGS;
  const [verdicts, facts, inventory] = await Promise.all([deps.verdicts.effective(shas), deps.binaries.factsFor(shas), deps.inventory.load()]);
  // In a worker with a deadline: a pathological argv must cost this host's evaluation, not the service.
  const result = await runPipelineBounded(
    {
      snapshot, loaded: deps.kb, inventory: attributionInventory(inventory?.inventory ?? null), binaryFacts: facts, verdicts, now,
      peerData: peerDirectoryData(inventory?.inventory ?? null, triage), triageModelConfidence: triage.modelConfidence,
    },
    PIPELINE_TIMEOUT_MS,
  );
  return { result, verdicts };
}

function seenBinaries(snapshot: InspectionSnapshot, result: PipelineResult): SeenBinary[] {
  const sizes = new Map<string, number>();
  for (const p of snapshot.processes) if (p.exe?.sha256) sizes.set(p.exe.sha256, p.exe.size);
  const seen = new Map<string, { processes: number; workloads: Set<string>; paths: Set<string> }>();
  for (const p of result.extraction.processes) {
    if (!p.exeSha256) continue;
    const entry = seen.get(p.exeSha256) ?? { processes: 0, workloads: new Set<string>(), paths: new Set<string>() };
    entry.processes += 1;
    entry.workloads.add(p.workload);
    if (p.exePath) entry.paths.add(p.exePath);
    seen.set(p.exeSha256, entry);
  }
  return [...seen].map(([sha256, e]) => ({
    sha256, processCount: e.processes, workloadCount: e.workloads.size, exePaths: [...e.paths].sort(), size: sizes.get(sha256) ?? null,
  }));
}

function findingUpserts(result: PipelineResult, kb: LoadedKb): FindingUpsert[] {
  const labels = new Map<string, string>();
  for (const w of result.report.workloads) for (const f of w.findings) labels.set(subjectId(f.subject), f.subject.label);
  const out = new Map<string, FindingUpsert>();
  for (const f of result.fused.findings) {
    const meta = kb.categories.get(f.category);
    const key = `${f.workload}|${f.subject.kind}|${f.subject.key}|${f.category}`;
    out.set(key, {
      workloadId: f.workload, subjectKind: f.subject.kind, subjectKey: f.subject.key, subjectLabel: labels.get(subjectId(f.subject)) ?? f.subject.key,
      category: f.category, family: f.family, grade: f.grade, allowed: f.allowed, grey: meta?.grey ?? false, kbVersion: f.kbVersion, evidence: f.evidence,
    });
  }
  return [...out.values()];
}

/** The compact per-group triage kept in the host's evaluation document. */
export function triageEntries(groups: PipelineResult['report']['undecided']): HostTriageEntry[] {
  return groups.map((g) => ({
    key: g.key, sha256: g.sha256, interpreter: g.interpreter, noHash: g.noHash, status: g.triage.status, claim: g.triage.claim, profile: g.triage.profile,
    clues: g.triage.clues, flags: g.triage.flags, flaggedWorkloads: g.triage.flaggedWorkloads,
  }));
}

/** The workload processes of a snapshot that are alive in it and have a hashed executable (the ones an artifact can be fetched through). */
export function liveExecutables(snapshot: InspectionSnapshot, isWorkload: (cgroup: string) => boolean): LiveExecutable[] {
  const out: LiveExecutable[] = [];
  for (const p of snapshot.processes) {
    if (p.exited || !p.exe?.sha256 || !isWorkload(p.cgroup)) continue;
    out.push({ pid: p.pid, startTicks: p.startTicks, sha256: p.exe.sha256, size: p.exe.size });
  }
  return out;
}

export class HostProcessor {
  private readonly state = new Map<string, { running: boolean; dirty: boolean }>();
  private readonly flights = new Set<Promise<void>>();
  private readonly timers = new Map<string, { timer: NodeJS.Timeout; since: number }>();
  private stopped = false;
  private undecidedListener: ((groups: PipelineResult['report']['undecided']) => Promise<unknown>) | null = null;

  constructor(private readonly deps: ProcessingDeps) {}

  /** Called with the host's undecided groups after each evaluation (automatic model investigation). Must not throw. */
  setUndecidedListener(listener: (groups: PipelineResult['report']['undecided']) => Promise<unknown>): void {
    this.undecidedListener = listener;
  }

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  private get intervalMs(): number {
    return (this.deps.evaluationIntervalSeconds ?? 0) * 1000;
  }

  /**
   * A report with a snapshot was stored (and merged into the host's pending window): archive the sample, ask for the artifacts of its
   * live processes, and evaluate now or when the window is due. Never throws.
   */
  onReport(sample: ReportedSample): void {
    if (this.stopped) return;
    const flight = this.handleReport(sample).catch((error: unknown) => this.deps.log(`report handling ${sample.serverId} failed: ${errorText(error)}`)).finally(() => this.flights.delete(flight));
    this.flights.add(flight);
  }

  private async handleReport(sample: ReportedSample): Promise<void> {
    const { serverId } = sample;
    void (this.deps.archive ?? NO_ARCHIVE).sample({ serverId, sensorId: sample.sensorId, receivedAt: sample.receivedAt, snapshot: sample.snapshot })
      .catch((error: unknown) => this.deps.log(`archive sample ${serverId} failed: ${errorText(error)}`));
    try {
      await this.requestArtifactsFor(serverId, sample.sensorId, sample.snapshot);
    } catch (error) {
      this.deps.log(`artifact requests ${serverId} failed: ${errorText(error)}`);
    }
    if (sample.flush === 'stored') this.schedule(serverId);
    if (this.intervalMs === 0) await this.flush(serverId);
    else if (sample.pendingSince) this.arm(serverId, sample.pendingSince);
  }

  /** The per-report artifact step: attribution only (no signatures, no fusion) over the newest sample. */
  private async requestArtifactsFor(serverId: string, sensorId: string, snapshot: InspectionSnapshot): Promise<void> {
    const { deps } = this;
    const live = liveExecutables(snapshot, () => true);
    if (live.length === 0 && (await deps.binaries.reanalysisWantedOn(serverId)).length === 0) return;
    const inventory = await deps.inventory.load();
    const provider = new NyabaseAttribution(attributionInventory(inventory?.inventory ?? null));
    await requestArtifacts(deps, serverId, sensorId, liveExecutables(snapshot, (cgroup) => provider.resolve(cgroup) !== null), this.now());
  }

  /** Arms the host's evaluation timer for a window that started at `since` (one timer per host, unref'd, cleared on stop). */
  private arm(serverId: string, since: Date): void {
    if (this.stopped) return;
    const existing = this.timers.get(serverId);
    // A new window (after a boot change) has a new start: the old window's timer would close it early.
    if (existing?.since === since.getTime()) return;
    if (existing) clearTimeout(existing.timer);
    const delay = Math.max(0, since.getTime() + this.intervalMs - this.now().getTime());
    const timer = setTimeout(() => {
      this.timers.delete(serverId);
      const flight = this.flush(serverId).catch((error: unknown) => this.deps.log(`window flush ${serverId} failed: ${errorText(error)}`)).finally(() => this.flights.delete(flight));
      this.flights.add(flight);
    }, delay);
    timer.unref();
    this.timers.set(serverId, { timer, since: since.getTime() });
  }

  /** Closes the host's pending window (it becomes the evaluated one) and evaluates it. */
  async flush(serverId: string): Promise<void> {
    const timer = this.timers.get(serverId);
    if (timer) clearTimeout(timer.timer);
    this.timers.delete(serverId);
    if (await this.deps.sensors.promotePending(serverId)) this.schedule(serverId);
  }

  /** After a restart: re-arm the evaluation timer of every host with a window being collected (due ones fire at once). */
  async resume(): Promise<void> {
    for (const w of await this.deps.sensors.pendingWindows()) this.arm(w.serverId, w.pendingSince);
  }

  /** Evaluates the host's evaluated window soon; calls during an evaluation coalesce into one more run. */
  schedule(serverId: string): void {
    if (this.stopped) return;
    const current = this.state.get(serverId);
    if (current?.running) {
      current.dirty = true;
      return;
    }
    this.state.set(serverId, { running: true, dirty: false });
    const flight = this.loop(serverId).finally(() => this.flights.delete(flight));
    this.flights.add(flight);
  }

  private async loop(serverId: string): Promise<void> {
    const state = this.state.get(serverId);
    if (!state) return;
    try {
      do {
        state.dirty = false;
        try {
          await this.evaluate(serverId);
        } catch (error) {
          this.deps.log(`processing ${serverId} failed: ${errorText(error)}`);
        }
      } while (state.dirty && !this.stopped);
    } finally {
      this.state.delete(serverId);
    }
  }

  /** Resolves when nothing is running or queued (tests, shutdown). Pending windows waiting for their timer do not count. */
  async idle(): Promise<void> {
    while (this.flights.size > 0) await Promise.all([...this.flights]);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await this.idle();
  }

  /** Re-evaluates every host that runs one of these binaries (new facts, a new verdict). */
  async scheduleForBinaries(shas: readonly string[]): Promise<void> {
    const hosts = new Set<string>();
    for (const sha of shas) for (const host of await this.deps.binaries.hostsRunning(sha)) hosts.add(host);
    for (const host of hosts) this.schedule(host);
  }

  /** One evaluation of one host's evaluated window (exposed for tests; `schedule` is the entry point). */
  async evaluate(serverId: string): Promise<void> {
    const { deps } = this;
    const row = await liveSnapshots(deps.db).selectAll('host_snapshots').where('host_snapshots.server_id', '=', serverId).executeTakeFirst();
    if (!row) return;
    const snapshot = zInspectionSnapshot.parse(row.snapshot);
    const now = this.now();
    const { result } = await evaluateSnapshot(deps, snapshot, now);

    await deps.findings.applyEvaluation(serverId, randomUUID(), row.taken_at, findingUpserts(result, deps.kb));
    const seen = seenBinaries(snapshot, result);
    await deps.binaries.recordHost(serverId, seen, now);
    // "Needed triage at some point": classified automatically does not count.
    await deps.binaries.markUndecidedSeen(result.report.undecided.filter((g) => isInvestigableGroup(g) && g.triage.status !== TriageStatus.Auto).map((g) => g.key), now);
    // Re-evaluations (new facts, a re-analysis request) also ask for what is still alive in the window; every report asks on its own sample.
    const workload = new Set(result.extraction.processes.map((p) => `${p.pid}@${p.startTicks}`));
    await requestArtifacts(deps, serverId, row.sensor_id, liveExecutables({ ...snapshot, processes: snapshot.processes.filter((p) => workload.has(`${p.pid}@${p.startTicks}`)) }, () => true), now);

    const evaluation: HostEvaluation = {
      counts: { workloads: result.report.counts.workloads, processes: result.report.counts.processes, findings: result.report.counts.findings },
      undecidedKeys: result.report.undecided.map((g) => g.key),
      triage: triageEntries(result.report.undecided),
    };
    const stored = await deps.db.updateTable('host_snapshots').set({ evaluation: json(evaluation), evaluated_at: now }).where('sensor_id', '=', row.sensor_id).where('taken_at', '=', row.taken_at).executeTakeFirst();
    if (Number(stored.numUpdatedRows) > 0) {
      const window = { from: (row.window_from ?? row.taken_at).toISOString(), to: row.taken_at.toISOString(), samples: row.window_samples };
      void (deps.archive ?? NO_ARCHIVE).evaluation({ serverId, sensorId: row.sensor_id, at: now, window, evaluation })
        .catch((error: unknown) => deps.log(`archive evaluation ${serverId} failed: ${errorText(error)}`));
    }
    // Flag episodes read the live evaluations, so they follow the stored evaluation (and precede the automatic investigation that keys on them).
    await new TriageStore(deps.db).updateFlagEpisodes(result.report.undecided.filter((g) => isInvestigableGroup(g) && g.triage.status === TriageStatus.Flagged).map((g) => g.key), now);
    await this.undecidedListener?.(result.report.undecided);
    deps.onEvaluated?.(serverId);
  }
}
