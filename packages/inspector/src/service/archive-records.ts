import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { RecordSink } from '../store/record-sink.js';
import { monthOf, recordsDirOf } from './archive-layout.js';
import { fsyncDirectory } from '../store/artifact-files.js';
import { writeZstdFileAtomically } from './zstd-lines.js';

/*
 * `<archive>/records/<YYYY-MM>/<YYYYMMDD-HHMMSS>-<n>.ndjson.zst`: the rows the retention prunes deleted, one line each:
 * {"t": "finding" | "binary" | "artifact_request", "prunedAt": ISO, "row": {...}}. A part is written whole (staged, fsynced, renamed),
 * so a crash leaves either all of a batch or none of it; a crash between the archive and the deletion archives the batch again
 * next time (duplicates are possible, losses are not).
 */
export class RecordsArchive implements RecordSink {
  private serial = 0;

  constructor(private readonly archiveDir: string) {}

  async archive(type: string, rows: readonly object[], prunedAt: Date): Promise<void> {
    if (rows.length === 0) return;
    const dir = join(recordsDirOf(this.archiveDir), monthOf(prunedAt));
    await mkdir(dir, { recursive: true, mode: 0o750 });
    const stamp = prunedAt.toISOString().replaceAll(/[-:]/g, '').slice(0, 15);
    const taken = new Set(await readdir(dir));
    let name: string;
    do {
      this.serial += 1;
      name = `${stamp}-${this.serial}.ndjson.zst`;
    } while (taken.has(name));
    const at = prunedAt.toISOString();
    await writeZstdFileAtomically(join(dir, name), rows.map((row) => JSON.stringify({ t: type, prunedAt: at, row })));
    // A new month directory (and records/) must be durable too.
    await fsyncDirectory(recordsDirOf(this.archiveDir));
    await fsyncDirectory(this.archiveDir);
  }
}
