import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { isRegular, listTar } from './tar.js';

/*
 * The data directory: `artifacts/<sha256>` (executables the sensors uploaded; mode 0644 inside a
 * 0700 directory, so the analyzer's container can read hard links of them) and `tmp/` (uploads in
 * flight). Every stored file's content hash equals its name: ingestion verifies it.
 */

const SHA256 = /^[0-9a-f]{64}$/;
const ERRORS_JSON_MAX_BYTES = 1024 * 1024;

export interface IngestResult {
  stored: { sha256: string; size: number }[];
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

  constructor(readonly dataDir: string) {
    this.artifactsDir = join(dataDir, 'artifacts');
    this.tmpDir = join(dataDir, 'tmp');
  }

  async init(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await mkdir(this.artifactsDir, { recursive: true, mode: 0o700 });
    await mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
    // Leftovers of uploads the process died in the middle of.
    for (const name of await readdir(this.tmpDir)) await rm(join(this.tmpDir, name), { recursive: true, force: true });
  }

  pathOf(sha256: string): string {
    if (!SHA256.test(sha256)) throw new Error('invalid sha256');
    return join(this.artifactsDir, sha256);
  }

  newTmpPath(): string {
    return join(this.tmpDir, randomUUID());
  }

  async has(sha256: string): Promise<boolean> {
    return stat(this.pathOf(sha256)).then((s) => s.isFile(), () => false);
  }

  async remove(sha256: string): Promise<void> {
    await rm(this.pathOf(sha256), { force: true });
  }

  /** Files in the artifacts directory (reconciliation after a crash between rename and database update). */
  async listStored(): Promise<string[]> {
    return (await readdir(this.artifactsDir)).filter((n) => SHA256.test(n));
  }

  /**
   * Takes the entries of an uploaded tar whose name is one of `wanted` and whose content hashes to that name; everything
   * else is ignored. Each artifact is written beside its final place and renamed, so a crash never leaves a partial file under its name.
   */
  async ingestTar(tarFile: string, wanted: ReadonlySet<string>, maxEntryBytes: number): Promise<IngestResult> {
    const stored: IngestResult['stored'] = [];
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
        await chmod(staged, 0o644);
        await rename(staged, this.pathOf(entry.name));
        stored.push({ sha256: entry.name, size: entry.size });
      } catch (error) {
        await rm(staged, { force: true });
        throw error;
      }
    }
    const got = new Set(stored.map((s) => s.sha256));
    return { stored, missing: [...wanted].filter((sha) => !got.has(sha)), errors };
  }
}
