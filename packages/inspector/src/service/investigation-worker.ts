import { zInspectionSnapshot } from '@nyabase/common';
import { contextForCase } from '../eval/cases.js';
import type { LoadedKb } from '../kb/load.js';
import { groupCase } from '../llm/bundle.js';
import type { ChatClient } from '../llm/client.js';
import { investigate, verdictSuggestion } from '../llm/investigate.js';
import { isInvestigableGroup } from '../pipeline/extract.js';
import type { UndecidedGroup } from '../pipeline/groups.js';
import { TriageStatus } from '../pipeline/triage-types.js';
import type { BinaryStore } from '../store/binaries.js';
import { stripNul, type Db } from '../store/db.js';
import { AUTO_REQUESTER, type InvestigationReason, type InvestigationStore } from '../store/misc.js';
import { liveSnapshots } from '../store/sensors.js';
import type { VerdictStore } from '../store/verdicts.js';
import { errorText, type Log } from './log.js';
import { evaluateSnapshot, type HostProcessor, type ProcessingDeps } from './processing.js';

/*
 * The model investigation queue worker. It runs only when `model.enabled`. The model never writes a
 * deciding verdict: its answer is stored as a `model` suggestion (weak evidence at most), and the
 * limit is `maxPerHour`. The bundle is rebuilt from the host's latest snapshot, so no raw
 * command lines are stored for it.
 */

const HOUR_MS = 60 * 60 * 1000;
const ERROR_RETRY_MS = 30_000;
/** After a transient model failure (gateway down, timeout, 429) the queue is left alone for this long instead of burning through it. */
const TRANSIENT_PAUSE_MS = 5 * 60_000;

/** The model never gave an answer (transport trouble, rate limit, timeout): not the binary's fault, so it does not count against it. */
export function isTransientFailure(result: { verdict: unknown; trace: { outcome: string } }): boolean {
  return result.verdict === null && (result.trace.outcome === 'timeout' || result.trace.outcome === 'error');
}

export interface InvestigationWorkerDeps {
  db: Db;
  kb: LoadedKb;
  investigations: InvestigationStore;
  binaries: BinaryStore;
  verdicts: VerdictStore;
  inventory: ProcessingDeps['inventory'];
  triage?: ProcessingDeps['triage'];
  processor: HostProcessor;
  client: ChatClient;
  model: string;
  maxPerHour: number;
  artifactsDir: string;
  log: Log;
  now?: () => Date;
  errorRetryMs?: number;
  transientPauseMs?: number;
}

export class InvestigationWorker {
  private running: Promise<void> | null = null;
  private dirty = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  private pausedUntil = 0;

  constructor(private readonly deps: InvestigationWorkerDeps) {}

  wake(): void {
    if (this.stopped) return;
    this.dirty = true;
    this.running ??= this.loop().finally(() => {
      this.running = null;
    });
  }

  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.idle();
  }

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  private async loop(): Promise<void> {
    const { investigations } = this.deps;
    while (this.dirty && !this.stopped) {
      this.dirty = false;
      try {
        for (;;) {
          if (this.stopped) return;
          if (await investigations.finishedSince(new Date(this.now().getTime() - HOUR_MS)) >= this.deps.maxPerHour) {
            this.deps.log('investigation rate limit reached; the queue resumes later');
            this.resumeLater(5 * 60_000);
            break;
          }
          const pause = this.pausedUntil - this.now().getTime();
          if (pause > 0) {
            this.resumeLater(pause);
            break;
          }
          const next = await investigations.claim(this.deps.model);
          if (!next) break;
          const wanted = next.reason === 'flagged'
            ? () => investigations.flaggedCandidates([next.sha256], this.now(), true)
            : () => investigations.autoCandidates([next.sha256], this.deps.model, this.now(), true);
          if (next.requestedBy === AUTO_REQUESTER && !(await wanted()).length) {
            // Queued by the service, but meanwhile decided, suggested or investigated: no model call.
            await investigations.finish(next.id, 'failed', null, { error: 'no longer wanted', quiet: true }, this.now());
            continue;
          }
          await this.run(next.id, next.sha256, next.reason);
        }
      } catch (error) {
        // A database error must not escape as an unhandled rejection: log, back off, try again.
        this.deps.log(`investigation queue failed, retrying in ${Math.round(ERROR_RETRY_MS / 1000)} s: ${errorText(error)}`);
        this.resumeLater(this.deps.errorRetryMs ?? ERROR_RETRY_MS);
      }
    }
  }

  private resumeLater(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.wake(), ms);
    this.timer.unref();
  }

  /** Each live host's undecided groups, evaluated one host at a time (the search stops at the first match). */
  private async *hostGroups(sha256: string): AsyncGenerator<readonly UndecidedGroup[]> {
    const { deps } = this;
    for (const serverId of await deps.binaries.hostsRunning(sha256)) {
      const row = await liveSnapshots(deps.db).select('host_snapshots.snapshot').where('host_snapshots.server_id', '=', serverId).executeTakeFirst();
      if (!row) continue;
      const { result } = await evaluateSnapshot(deps, zInspectionSnapshot.parse(row.snapshot), this.now());
      yield result.report.undecided;
    }
  }

  private async run(id: number, sha256: string, reason: InvestigationReason): Promise<void> {
    const { deps } = this;
    try {
      const group = await investigationGroup(this.hostGroups(sha256), sha256, reason);
      if (group === null || group === 'undecided') {
        const error = group === null ? 'the binary is not running undecided anywhere' : 'the binary is no longer flagged';
        await deps.investigations.finish(id, 'failed', null, { error, quiet: true }, this.now());
        return;
      }
      const { bundle, context } = groupCase(group);
      const asRecord = bundle as unknown as Record<string, unknown>;
      const result = await investigate({
        client: deps.client, model: deps.model, kb: deps.kb.kb, bundle: asRecord,
        context: contextForCase({ bundle: asRecord, context }, deps.kb.kb, deps.artifactsDir),
      });
      const suggestion = result.verdict ? verdictSuggestion(group, result.verdict, deps.model, deps.kb.kb, this.now().toISOString()) : null;
      if (suggestion) await deps.verdicts.add(suggestion);
      const transient = isTransientFailure(result);
      await deps.investigations.finish(id, result.verdict ? 'done' : 'failed', result.verdict, transient ? { ...result.trace, transient: true } : result.trace, this.now());
      if (transient) {
        this.pausedUntil = this.now().getTime() + (deps.transientPauseMs ?? TRANSIENT_PAUSE_MS);
        deps.log(`investigation ${id}: the model did not answer (${result.trace.errors.at(-1) ?? result.trace.outcome}); the queue pauses`);
      }
      if (suggestion) await deps.processor.scheduleForBinaries([sha256]);
    } catch (error) {
      deps.log(`investigation ${id} failed: ${errorText(error)}`);
      await deps.investigations.finish(id, 'failed', null, { error: stripNul(errorText(error)) }, this.now());
    }
  }
}

/**
 * The group to investigate among the live hosts' undecided groups. A `flagged` investigation needs a host where the binary is flagged
 * (it can be flagged on one host and quiet on another); `undecided` = some host has it undecided but none flagged it; null = no host.
 */
export async function investigationGroup(hosts: AsyncIterable<readonly UndecidedGroup[]>, sha256: string, reason: InvestigationReason): Promise<UndecidedGroup | 'undecided' | null> {
  let undecided = false;
  for await (const groups of hosts) {
    const group = groups.find((g) => g.key === sha256 && isInvestigableGroup(g));
    if (!group) continue;
    if (reason !== 'flagged' || group.triage.status === TriageStatus.Flagged) return group;
    undecided = true;
  }
  return undecided ? 'undecided' : null;
}
