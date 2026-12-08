import type { AnalyzerBatchResponse } from '../analyzers/contract.js';
import { zBinaryFacts } from '../analyzers/binary-facts.js';
import { SOLO_AFTER_BATCH_FAILURES, type BinaryStore } from '../store/binaries.js';
import type { AnalyzerRunner } from './analyzer-runner.js';
import type { ArtifactStore } from './artifact-store.js';
import { errorText, type Log } from './log.js';

/*
 * The analyzer queue: binaries with an artifact on disk and no facts. One batch at a time
 * (concurrency 1), woken by stored uploads (no polling). A batch that cannot run (docker down,
 * timeout) is retried with a backoff; a binary the extractor rejects becomes `unavailable`.
 * A batch failure is counted per binary: after `SOLO_AFTER_BATCH_FAILURES` a binary runs alone, and one
 * that fails alone `MAX_SOLO_FAILURES` times is failed for good, so one poison executable cannot block
 * the queue. Saving one item's facts failing only fails that item.
 * After facts arrive, `onFacts` re-evaluates the hosts running those binaries.
 */

const BATCH_ITEMS = 16;
const BACKOFF_START_MS = 30_000;
const BACKOFF_MAX_MS = 10 * 60_000;

export interface AnalysisWorkerDeps {
  binaries: BinaryStore;
  artifacts: ArtifactStore;
  runner: AnalyzerRunner;
  log: Log;
  onFacts: (shas: string[]) => Promise<void> | void;
  now?: () => Date;
  backoffStartMs?: number;
}

export class AnalysisWorker {
  private running: Promise<void> | null = null;
  private dirty = false;
  private stopped = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private backoffMs: number;

  constructor(private readonly deps: AnalysisWorkerDeps) {
    this.backoffMs = deps.backoffStartMs ?? BACKOFF_START_MS;
  }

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
    if (this.retryTimer) clearTimeout(this.retryTimer);
    // The running batch can take up to the analyzer timeout (40 min); the container's stop grace is seconds.
    this.deps.runner.abort?.();
    await this.idle();
  }

  private async loop(): Promise<void> {
    while (this.dirty && !this.stopped) {
      this.dirty = false;
      try {
        if (await this.batch()) this.dirty = true;
        this.backoffMs = this.deps.backoffStartMs ?? BACKOFF_START_MS;
      } catch (error) {
        if (this.stopped) return;
        this.deps.log(`analyzer batch failed, retrying in ${Math.round(this.backoffMs / 1000)} s: ${errorText(error)}`);
        this.retryTimer = setTimeout(() => this.wake(), this.backoffMs);
        this.retryTimer.unref();
        this.backoffMs = Math.min(this.backoffMs * 2, BACKOFF_MAX_MS);
      }
    }
  }

  /** One batch; true when there may be more. */
  private async batch(): Promise<boolean> {
    const { binaries, artifacts, runner } = this.deps;
    const now = (this.deps.now ?? (() => new Date()))();
    const queued = await binaries.awaitingAnalysis(BATCH_ITEMS);
    if (queued.length === 0) return false;
    const present: typeof queued = [];
    for (const item of queued) {
      if (await artifacts.has(item.sha256)) present.push(item);
      else {
        // The file is gone (evicted, or lost before the database update): ask the sensor again the next time the binary is seen.
        await binaries.clearArtifact(item.sha256);
      }
    }
    if (present.length === 0) return queued.length === BATCH_ITEMS;
    // A binary that already sank batches runs alone (first), so the others are not dragged down with it.
    const suspect = present.find((i) => i.batchFailures >= SOLO_AFTER_BATCH_FAILURES);
    const members = suspect ? [suspect] : present;
    if (this.stopped) return false;
    let response: Awaited<ReturnType<AnalyzerRunner['run']>>;
    try {
      response = await runner.run(members.map((i) => ({ sha256: i.sha256, file: artifacts.pathOf(i.sha256) })));
    } catch (error) {
      // Not the binaries' fault: shutting down, or the analyzer could not be started at all.
      if (!this.stopped && !/^cannot run /.test(errorText(error))) {
        await binaries.batchFailed(members.map((i) => i.sha256), members.length === 1, errorText(error), now);
      }
      throw error;
    }
    const results = new Map(response.results.map((r) => [r.sha256, r]));
    const analyzed: string[] = [];
    for (const item of members) {
      try {
        if (await this.settle(item.sha256, results.get(item.sha256), response.version, now)) analyzed.push(item.sha256);
      } catch (error) {
        // Saving one item's facts failed (e.g. a value the database rejects): that item fails, the rest of the batch stands.
        this.deps.log(`analysis of ${item.sha256} could not be stored: ${errorText(error)}`);
        await binaries.artifactFailed(item.sha256, `facts could not be stored: ${errorText(error)}`, now).catch((inner: unknown) => this.deps.log(`marking ${item.sha256} failed: ${errorText(inner)}`));
      }
    }
    if (analyzed.length > 0) await this.deps.onFacts(analyzed);
    return true;
  }

  /** Records one item's outcome; true when facts were stored. */
  private async settle(sha256: string, result: AnalyzerBatchResponse['results'][number] | undefined, version: string, now: Date): Promise<boolean> {
    const { binaries } = this.deps;
    if (!result?.ok) {
      await binaries.artifactFailed(sha256, result ? result.error : 'no result for the item', now);
      return false;
    }
    const facts = zBinaryFacts.safeParse(result.facts);
    if (facts.success && facts.data.sha256 === sha256) {
      await binaries.saveFacts(sha256, facts.data, version, now);
      return true;
    }
    await binaries.artifactFailed(sha256, `facts do not validate: ${facts.success ? 'sha256 mismatch' : facts.error.issues[0]?.message ?? 'invalid'}`, now);
    return false;
  }
}
