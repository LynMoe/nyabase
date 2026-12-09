import type { BinaryStore } from '../store/binaries.js';
import type { ArtifactStore } from './artifact-store.js';
import { errorText, type Log } from './log.js';

/*
 * Compresses artifacts that are stored raw (uploaded before compression existed, or too big to compress during the upload), one at
 * a time, and only while the analyzer is idle: compressing (~10 MB/s on the production manager) must never slow down analysis.
 * Each file is crash-safe (`ArtifactStore.compress`: staged, fsynced, renamed, then the raw file is removed); a crash at any point
 * leaves a readable artifact and startup reconciliation settles the record.
 */

const BUSY_RETRY_MS = 15_000;

export interface ArtifactCompactorDeps {
  artifacts: ArtifactStore;
  binaries: BinaryStore;
  /** True while an analyzer batch runs. */
  isBusy: () => boolean;
  log: Log;
  busyRetryMs?: number;
}

export class ArtifactCompactor {
  private running: Promise<void> | null = null;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  private again = false;
  /** Artifacts compressed since start (for the log and tests). */
  compressed = 0;

  constructor(private readonly deps: ArtifactCompactorDeps) {}

  wake(): void {
    if (this.stopped) return;
    this.again = true;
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

  private async loop(): Promise<void> {
    while (this.again && !this.stopped) {
      this.again = false;
      try {
        if (this.deps.isBusy()) {
          this.timer = setTimeout(() => this.wake(), this.deps.busyRetryMs ?? BUSY_RETRY_MS);
          this.timer.unref();
          return;
        }
        if (await this.compactOne()) this.again = true;
      } catch (error) {
        this.deps.log(`artifact compression failed: ${errorText(error)}`);
        this.timer = setTimeout(() => this.wake(), (this.deps.busyRetryMs ?? BUSY_RETRY_MS) * 4);
        this.timer.unref();
      }
    }
  }

  /** Compresses the next raw artifact; false when none is left. */
  async compactOne(): Promise<boolean> {
    const { artifacts, binaries } = this.deps;
    const recorded = await binaries.artifactRecords();
    const next = (await artifacts.listStored()).find((f) => f.raw && !f.compressed && recorded.has(f.sha256));
    if (!next) return false;
    // Under the store's lock (eviction and pruning remove files through it): re-check the record, so a file evicted while we
    // were choosing is not compressed back into existence as an orphan.
    await artifacts.exclusive(async () => {
      if (!(await binaries.artifactRecords()).has(next.sha256)) return;
      const bytes = await artifacts.compress(next.sha256);
      if (bytes === null) return;
      await binaries.setArtifactStoredBytes(next.sha256, bytes);
      this.compressed += 1;
    });
    return true;
  }
}
