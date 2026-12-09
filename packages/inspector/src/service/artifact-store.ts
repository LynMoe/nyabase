import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { compressFile, locateArtifact, rawArtifactPath, readArtifactPrefix, stageArtifact, zstArtifactPath, type ArtifactFile, type ArtifactPrefix } from '../store/artifact-files.js';
import { isRegular, listTar } from './tar.js';

/*
 * The data directory: `artifacts/<sha256>.zst` (executables the sensors uploaded, zstd-compressed after their hash was verified;
 * `artifacts/<sha256>` is the raw form of files stored before compression existed, or too big to compress during the upload, until
 * the background compactor gets to them), `tmp/` (uploads in flight) and `analyze-tmp/` (the analyzer's per-batch plain copies).
 * Every stored file's content hash equals its name: ingestion verifies it before compressing.
 */

const SHA256 = /^[0-9a-f]{64}$/;
const STORED_NAME = /^([0-9a-f]{64})(\.zst)?$/;
/** Uploads are compressed inside the request up to this many source bytes per tar (the sensor waits for the response: 120 s); the rest stays raw for the compactor. */
const INLINE_COMPRESS_BYTES = 64 * 1024 * 1024;
const ERRORS_JSON_MAX_BYTES = 1024 * 1024;

export interface IngestResult {
  /** `size` is the original size, `storedBytes` what the file takes on disk (null: kept raw, the compactor compresses it later). */
  stored: { sha256: string; size: number; storedBytes: number | null }[];
  /** Requested hashes that were not in the tar (or failed verification). */
  missing: string[];
  /** The sensor's `errors.json`, as sent (an array), or null when absent / unreadable. */
  errors: unknown[] | null;
}

async function readJsonRange(file: string, offset: number, size: number): Promise<unknown[] | null> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(size);
    await handle.read(buffer, 0, size, offset);
    const parsed = JSON.parse(buffer.toString('utf8')) as unknown;
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

export class ArtifactStore {
  readonly artifactsDir: string;
  readonly tmpDir: string;
  /** Per-batch plain copies for the analyzer container; emptied at start. */
  readonly analyzeDir: string;

  constructor(readonly dataDir: string, private readonly inlineCompressBytes = INLINE_COMPRESS_BYTES) {
    this.artifactsDir = join(dataDir, 'artifacts');
    this.tmpDir = join(dataDir, 'tmp');
    this.analyzeDir = join(dataDir, 'analyze-tmp');
  }

  async init(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await mkdir(this.artifactsDir, { recursive: true, mode: 0o700 });
    await mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
    // Leftovers of uploads the process died in the middle of.
    for (const name of await readdir(this.tmpDir)) await rm(join(this.tmpDir, name), { recursive: true, force: true });
    await mkdir(this.analyzeDir, { recursive: true, mode: 0o755 });
    for (const name of await readdir(this.analyzeDir)) await rm(join(this.analyzeDir, name), { recursive: true, force: true });
    // Compressions the process died in the middle of.
    for (const name of await readdir(this.artifactsDir)) if (name.endsWith('.tmp')) await rm(join(this.artifactsDir, name), { force: true });
  }

  /** The raw file's path (it may not exist: the artifact may be stored compressed; use `locate` / `stage` / `readPrefix`). */
  pathOf(sha256: string): string {
    return rawArtifactPath(this.artifactsDir, sha256);
  }

  locate(sha256: string): Promise<ArtifactFile | null> {
    return locateArtifact(this.artifactsDir, sha256);
  }

  /** A plain file `target` with the artifact's content (hard link of the raw file or a decompressed copy). */
  stage(sha256: string, target: string): Promise<void> {
    return stageArtifact(this.artifactsDir, sha256, target);
  }

  readPrefix(sha256: string, maxBytes: number): Promise<ArtifactPrefix | null> {
    return readArtifactPrefix(this.artifactsDir, sha256, maxBytes);
  }

  newTmpPath(): string {
    return join(this.tmpDir, randomUUID());
  }

  async has(sha256: string): Promise<boolean> {
    return (await this.locate(sha256)) !== null;
  }

  private lock: Promise<unknown> = Promise.resolve();

  /** Runs `work` after every earlier `exclusive` / `remove` finished: compaction and eviction of an artifact never overlap. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.lock.then(work, work);
    this.lock = run.catch(() => undefined);
    return run;
  }

  remove(sha256: string): Promise<void> {
    return this.exclusive(() => this.removeFiles(sha256));
  }

  private async removeFiles(sha256: string): Promise<void> {
    await rm(this.pathOf(sha256), { force: true });
    await rm(zstArtifactPath(this.artifactsDir, sha256), { force: true });
    await rm(`${zstArtifactPath(this.artifactsDir, sha256)}.tmp`, { force: true });
  }

  /** The artifacts in the directory, by form (reconciliation after a crash between a rename and the database update). */
  async listStored(): Promise<{ sha256: string; raw: boolean; compressed: boolean }[]> {
    const found = new Map<string, { sha256: string; raw: boolean; compressed: boolean }>();
    for (const name of await readdir(this.artifactsDir)) {
      const match = STORED_NAME.exec(name);
      if (!match) continue;
      const entry = found.get(match[1] as string) ?? { sha256: match[1] as string, raw: false, compressed: false };
      if (match[2]) entry.compressed = true;
      else entry.raw = true;
      found.set(entry.sha256, entry);
    }
    return [...found.values()];
  }

  /**
   * Compresses one raw artifact (crash-safe: `<sha>.zst.tmp`, fsync, rename, then the raw file is removed). Returns the stored size,
   * or null when there was nothing to do (not raw any more).
   */
  async compress(sha256: string): Promise<number | null> {
    const found = await this.locate(sha256);
    if (!found || found.compressed) {
      if (found?.compressed) await rm(this.pathOf(sha256), { force: true });
      return found?.compressed ? found.bytes : null;
    }
    const bytes = await compressFile(found.path, zstArtifactPath(this.artifactsDir, sha256), found.bytes);
    await rm(found.path, { force: true });
    return bytes;
  }

  /**
   * Takes the entries of an uploaded tar whose name is one of `wanted` and whose content hashes to that name; everything
   * else is ignored. Each artifact is written beside its final place and renamed, so a crash never leaves a partial file under its name.
   */
  async ingestTar(tarFile: string, wanted: ReadonlySet<string>, maxEntryBytes: number): Promise<IngestResult> {
    const stored: IngestResult['stored'] = [];
    let inlineBudget = this.inlineCompressBytes;
    let errors: unknown[] | null = null;
    for await (const entry of listTar(tarFile)) {
      if (!isRegular(entry)) continue;
      if (entry.name === 'errors.json') {
        if (entry.size > ERRORS_JSON_MAX_BYTES) continue;
        errors = await readJsonRange(tarFile, entry.offset, entry.size);
        continue;
      }
      if (!SHA256.test(entry.name) || !wanted.has(entry.name) || entry.size > maxEntryBytes || stored.some((s) => s.sha256 === entry.name)) continue;
      const staged = this.newTmpPath();
      const hash = createHash('sha256');
      const tee = new Transform({ transform(chunk: Buffer, _enc, done) { hash.update(chunk); done(null, chunk); } });
      try {
        await pipeline(createReadStream(tarFile, { start: entry.offset, end: Math.max(entry.offset, entry.offset + entry.size - 1) }), tee, createWriteStream(staged, { mode: 0o644 }));
        if (entry.size === 0 || hash.digest('hex') !== entry.name) {
          await rm(staged, { force: true });
          continue;
        }
        let storedBytes: number | null = null;
        const existing = await this.locate(entry.name);
        if (entry.size <= inlineBudget) {
          inlineBudget -= entry.size;
          storedBytes = await compressFile(staged, zstArtifactPath(this.artifactsDir, entry.name), entry.size);
          await rm(this.pathOf(entry.name), { force: true });
          await rm(staged, { force: true });
        } else if (existing?.compressed) {
          // Already stored compressed: keep that file and its recorded size, drop the new raw copy.
          storedBytes = existing.bytes;
          await rm(staged, { force: true });
        } else {
          await chmod(staged, 0o644);
          await rename(staged, this.pathOf(entry.name));
        }
        stored.push({ sha256: entry.name, size: entry.size, storedBytes });
      } catch (error) {
        await rm(staged, { force: true });
        throw error;
      }
    }
    const got = new Set(stored.map((s) => s.sha256));
    return { stored, missing: [...wanted].filter((sha) => !got.has(sha)), errors };
  }
}
