import { createReadStream } from 'node:fs';
import { open, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fsyncDirectory } from '../store/artifact-files.js';
import { constants, createZstdCompress, createZstdDecompress, type ZstdCompress } from 'node:zlib';

/*
 * One zstd frame per file, written line by line (NDJSON). Parameters were measured on production snapshots of two hosts
 * (12 consecutive one-minute samples, 0.19 and 0.74 MB each; Node 22 zstd, streaming with a flush per line):
 *   level 3 / wl 22: ~2.5 KB per later sample, 360 MB/s     level 9 / wl 24: ~2.0 KB per later sample (~113x), ~250 MB/s
 *   level 15:        ~1.95 KB, 127 MB/s                      long-distance matching on top of wl 24: slightly worse (58.9 vs 55.3 KB per 9 samples)
 * so level 9, windowLog 24 (16 MiB: ~20 consecutive samples of the biggest host stay in the window), no LDM.
 * Memory per open stream ~20 MiB RSS (7 hosts: ~140 MiB). A sample costs ~1-2 KB after the first of the day (~45 KB).
 */
export const ARCHIVE_ZSTD_PARAMS = {
  [constants.ZSTD_c_compressionLevel]: 9,
  [constants.ZSTD_c_windowLog]: 24,
} as const;

/** Appends lines to a new file as one zstd frame. After `writeLine` resolves the line is in the file (a crash loses at most the line being written). */
export class ZstdLineWriter {
  private readonly pending: Buffer[] = [];
  private closed = false;

  private constructor(private readonly handle: FileHandle, private readonly zstd: ZstdCompress, readonly path: string) {
    zstd.on('data', (chunk: Buffer) => this.pending.push(chunk));
  }

  /** Creates the file (fails when it exists: a part file is never appended to). */
  static async create(path: string, params: Record<number, number> = ARCHIVE_ZSTD_PARAMS): Promise<ZstdLineWriter> {
    const handle = await open(path, 'wx', 0o640);
    return new ZstdLineWriter(handle, createZstdCompress({ params }), path);
  }

  async writeLine(text: string): Promise<void> {
    if (this.closed) throw new Error('archive part is closed');
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error): void => reject(error);
      this.zstd.once('error', failed);
      this.zstd.write(`${text}\n`, (error) => {
        if (error) return failed(error);
        this.zstd.flush(constants.ZSTD_e_flush, () => {
          this.zstd.off('error', failed);
          resolve();
        });
      });
    });
    await this.drain();
  }

  private async drain(): Promise<void> {
    if (this.pending.length === 0) return;
    const data = Buffer.concat(this.pending.splice(0));
    await this.handle.write(data, 0, data.length);
  }

  /** Ends the frame, fsyncs and closes. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await new Promise<void>((resolve, reject) => {
        this.zstd.once('error', reject);
        this.zstd.once('end', () => resolve());
        this.zstd.end();
      });
      await this.drain();
      await this.handle.sync();
    } finally {
      await this.handle.close();
    }
  }

  /** Drops the file's resources without finishing the frame (after a failed write). */
  async abandon(): Promise<void> {
    this.closed = true;
    this.zstd.destroy();
    await this.handle.close().catch(() => undefined);
  }
}

/** Writes all `lines` to `<path>` atomically: staged as `<path>.tmp`, complete frame, fsynced, renamed. Throws on any failure and leaves nothing behind. */
export async function writeZstdFileAtomically(path: string, lines: Iterable<string>): Promise<void> {
  const staged = `${path}.tmp`;
  await rm(staged, { force: true });
  const writer = await ZstdLineWriter.create(staged);
  try {
    for (const line of lines) await writer.writeLine(line);
    await writer.close();
  } catch (error) {
    await writer.abandon();
    await rm(staged, { force: true });
    throw error;
  }
  await rename(staged, path);
  // The caller deletes its source of truth next: the rename itself must be durable.
  await fsyncDirectory(dirname(path));
}

/**
 * The complete lines of a zstd NDJSON file. Node's decoder does not complain about a frame cut short (the writer crashed): every line
 * that reached the file is yielded and a trailing partial line is dropped. A file that is not zstd is an error.
 */
export async function* readZstdLines(path: string): AsyncGenerator<string> {
  const input = createReadStream(path);
  const zstd = createZstdDecompress();
  input.on('error', (error) => zstd.destroy(error));
  zstd.setEncoding('utf8');
  input.pipe(zstd);
  let rest = '';
  try {
    for await (const chunk of zstd) {
      rest += chunk as string;
      let at = rest.indexOf('\n');
      while (at >= 0) {
        const line = rest.slice(0, at);
        rest = rest.slice(at + 1);
        if (line) yield line;
        at = rest.indexOf('\n');
      }
    }
  } finally {
    input.destroy();
    zstd.destroy();
  }
}
