import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, link, open, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { constants, createZstdCompress, createZstdDecompress } from 'node:zlib';

/*
 * Stored executables: `<sha256>` (raw, as uploaded) or `<sha256>.zst` (one zstd frame). New uploads are compressed after their hash
 * is verified; raw files from before are compressed in the background (`ArtifactCompactor`). Every reader goes through here, so both
 * forms work everywhere. Level 10 with a 128 MiB window (`--long=27` equivalent: long-distance matching) compresses ELF ~3.0-3.5x
 * (a 125 MB Node binary: 3.55x at ~58 MB/s here, so ~10 MB/s on the production manager; decompression ~740 MB/s); the pledged source
 * size keeps the compressor's memory proportional to the file, not to the window.
 */

export const ARTIFACT_ZSTD_PARAMS = {
  [constants.ZSTD_c_compressionLevel]: 10,
  [constants.ZSTD_c_windowLog]: 27,
  [constants.ZSTD_c_enableLongDistanceMatching]: 1,
} as const;

const SHA256 = /^[0-9a-f]{64}$/;

export function rawArtifactPath(dir: string, sha256: string): string {
  if (!SHA256.test(sha256)) throw new Error('invalid sha256');
  return join(dir, sha256);
}

export function zstArtifactPath(dir: string, sha256: string): string {
  return `${rawArtifactPath(dir, sha256)}.zst`;
}

export interface ArtifactFile {
  path: string;
  compressed: boolean;
  /** Bytes on disk. */
  bytes: number;
}

/** The file that holds the artifact: the compressed one when both exist (a crash between the rename and the removal of the raw file). */
export async function locateArtifact(dir: string, sha256: string): Promise<ArtifactFile | null> {
  const zst = zstArtifactPath(dir, sha256);
  const zstInfo = await stat(zst).catch(() => null);
  if (zstInfo?.isFile()) return { path: zst, compressed: true, bytes: zstInfo.size };
  const raw = rawArtifactPath(dir, sha256);
  const rawInfo = await stat(raw).catch(() => null);
  return rawInfo?.isFile() ? { path: raw, compressed: false, bytes: rawInfo.size } : null;
}

export async function fsyncDirectory(dir: string): Promise<void> {
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Compresses `source` into `<target>` crash-safely: written as `<target>.tmp`, fsynced, renamed, the directory fsynced. The source is
 * left alone (the caller removes it afterwards). Returns the compressed size.
 */
export async function compressFile(source: string, target: string, sourceBytes: number): Promise<number> {
  const staged = `${target}.tmp`;
  await rm(staged, { force: true });
  try {
    await pipeline(
      createReadStream(source),
      createZstdCompress({ params: ARTIFACT_ZSTD_PARAMS, pledgedSrcSize: sourceBytes }),
      createWriteStream(staged, { flags: 'wx', mode: 0o644 }),
    );
    const handle = await open(staged, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    await rm(staged, { force: true });
    throw error;
  }
  const bytes = (await stat(staged)).size;
  await rename(staged, target);
  await fsyncDirectory(dirname(target));
  return bytes;
}

/** Writes the decompressed content of `zstFile` to `target` (mode 0644). */
export async function decompressFile(zstFile: string, target: string): Promise<void> {
  try {
    await pipeline(createReadStream(zstFile), createZstdDecompress(), createWriteStream(target, { flags: 'wx', mode: 0o644 }));
  } catch (error) {
    await rm(target, { force: true });
    throw error;
  }
}

/** Where `<sha256>` content ends up for a reader that wants a plain file: a hard link of the raw file, or a decompressed copy. */
export async function stageArtifact(dir: string, sha256: string, target: string): Promise<void> {
  // The raw file may vanish while we look (the compactor removes it once the compressed one is in place): try both forms.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const found = await locateArtifact(dir, sha256);
    if (!found) break;
    try {
      if (found.compressed) await decompressFile(found.path, target);
      else {
        await link(found.path, target).catch(() => copyFile(found.path, target));
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  throw new Error(`artifact ${sha256} is not stored`);
}

export interface ArtifactPrefix {
  buffer: Buffer;
  /** The artifact has more bytes than were read. */
  truncated: boolean;
}

/** The first `maxBytes` bytes of the artifact (decompressed as needed), or null when it is not stored. */
export async function readArtifactPrefix(dir: string, sha256: string, maxBytes: number): Promise<ArtifactPrefix | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const found = await locateArtifact(dir, sha256);
    if (!found) return null;
    try {
      const chunks: Buffer[] = [];
      let got = 0;
      const input = createReadStream(found.path, found.compressed ? {} : { start: 0, end: maxBytes });
      const source = found.compressed ? input.pipe(createZstdDecompress()) : input;
      input.on('error', (error) => source.destroy(error));
      try {
        for await (const chunk of source) {
          chunks.push(chunk as Buffer);
          got += (chunk as Buffer).length;
          if (got > maxBytes) break;
        }
      } finally {
        input.destroy();
        source.destroy();
      }
      const all = Buffer.concat(chunks);
      return { buffer: all.subarray(0, maxBytes), truncated: all.length > maxBytes };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return null;
}
