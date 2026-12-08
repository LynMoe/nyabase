import { zBinaryFacts } from '../analyzers/binary-facts.js';
import type { BinaryStore } from '../store/binaries.js';
import type { AnalyzerRunner } from './analyzer-runner.js';
import type { ArtifactStore } from './artifact-store.js';
import { errorText, type Log } from './log.js';

/*
 * The analyzer queue: binaries with an artifact on disk and no facts. One batch at a time
 * (concurrency 1), woken by stored uploads (no polling). A batch that cannot run (docker down,
 * timeout) is retried with a backoff; a binary the extractor rejects becomes `unavailable`.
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
    await this.idle();
  }

  private async loop(): Promise<void> {
    while (this.dirty && !this.stopped) {
      this.dirty = false;
      try {
        if (await this.batch()) this.dirty = true;
        this.backoffMs = this.deps.backoffStartMs ?? BACKOFF_START_MS;
      } catch (error) {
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
    const response = await runner.run(present.map((i) => ({ sha256: i.sha256, file: artifacts.pathOf(i.sha256) })));
    const results = new Map(response.results.map((r) => [r.sha256, r]));
    const analyzed: string[] = [];
    for (const item of present) {
      const result = results.get(item.sha256);
      if (result?.ok) {
        const facts = zBinaryFacts.safeParse(result.facts);
        if (facts.success && facts.data.sha256 === item.sha256) {
          await binaries.saveFacts(item.sha256, facts.data, response.version, now);
          analyzed.push(item.sha256);
          continue;
        }
        await binaries.artifactFailed(item.sha256, `facts do not validate: ${facts.success ? 'sha256 mismatch' : facts.error.issues[0]?.message ?? 'invalid'}`, now);
      } else {
        await binaries.artifactFailed(item.sha256, result ? result.error : 'no result for the item', now);
      }
    }
    if (analyzed.length > 0) await this.deps.onFacts(analyzed);
    return true;
  }
}
