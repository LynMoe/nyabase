import { open } from 'node:fs/promises';

/*
 * A minimal tar reader for the sensor's artifact uploads (`nyabase-sensor fetch`: GNU headers, regular
 * entries named by sha256 plus `errors.json`). It lists entries from a file on disk; content is read
 * by byte range, so nothing is held in memory. Anything unusual (sparse, links, base-256 sizes) is
 * listed with its type and left to the caller to ignore. Entries are never extracted by path.
 */

export interface TarEntry {
  name: string;
  size: number;
  /** Type flag character: "0" or "\0" regular file, "L" GNU long name, "x"/"g" pax, others as written. */
  type: string;
  /** Byte offset of the content in the file. */
  offset: number;
}

const BLOCK = 512;

function text(buffer: Buffer, start: number, end: number): string {
  const slice = buffer.subarray(start, end);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul < 0 ? slice.length : nul).toString('utf8');
}

function octal(buffer: Buffer, start: number, end: number): number | null {
  if ((buffer[start] ?? 0) & 0x80) return null;
  const value = text(buffer, start, end).trim();
  if (value === '') return 0;
  return /^[0-7]+$/.test(value) ? Number.parseInt(value, 8) : null;
}

function headerChecksumOk(header: Buffer): boolean {
  const stored = octal(header, 148, 156);
  if (stored === null) return false;
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : (header[i] as number);
  return sum === stored;
}

/** Entries of a tar file in order; stops at the end marker or the first malformed header (throws on a bad header). */
export async function* listTar(file: string): AsyncGenerator<TarEntry> {
  const handle = await open(file, 'r');
  try {
    const { size: fileSize } = await handle.stat();
    const header = Buffer.alloc(BLOCK);
    let position = 0;
    let longName: string | null = null;
    while (position + BLOCK <= fileSize) {
      const { bytesRead } = await handle.read(header, 0, BLOCK, position);
      if (bytesRead < BLOCK) throw new Error('truncated tar header');
      if (header.every((b) => b === 0)) return;
      if (!headerChecksumOk(header)) throw new Error('bad tar header checksum');
      const entrySize = octal(header, 124, 136);
      if (entrySize === null) throw new Error('unsupported tar entry size encoding');
      const type = header[156] === 0 ? '0' : String.fromCharCode(header[156] as number);
      const prefix = text(header, 345, 500);
      const base = text(header, 0, 100);
      const offset = position + BLOCK;
      if (offset + entrySize > fileSize) throw new Error('tar entry runs past the end of the file');
      if (type === 'L') {
        const nameBuffer = Buffer.alloc(Math.min(entrySize, 4096));
        await handle.read(nameBuffer, 0, nameBuffer.length, offset);
        longName = text(nameBuffer, 0, nameBuffer.length);
      } else {
        const name = longName ?? (prefix !== '' && header.subarray(257, 262).toString('latin1') === 'ustar' ? `${prefix}/${base}` : base);
        longName = null;
        yield { name, size: entrySize, type, offset };
      }
      position = offset + Math.ceil(entrySize / BLOCK) * BLOCK;
    }
  } finally {
    await handle.close();
  }
}

export function isRegular(entry: TarEntry): boolean {
  return entry.type === '0';
}
