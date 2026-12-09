import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { dayOf, hostsDirOf, recordsDirOf } from './archive-layout.js';
import { readZstdLines } from './zstd-lines.js';

export type ArchiveType = 'sample' | 'evaluation' | 'record';

export interface ArchiveFilter {
  serverId?: string;
  from?: Date;
  to?: Date;
  type?: ArchiveType;
}

async function names(dir: string): Promise<string[]> {
  return (await readdir(dir).catch(() => [])).sort();
}

function stampOf(entry: Record<string, unknown>): Date | null {
  const raw = entry.t === 'sample' ? entry.receivedAt : entry.t === 'evaluation' ? entry.at : entry.prunedAt;
  const at = typeof raw === 'string' ? new Date(raw) : null;
  return at && !Number.isNaN(at.getTime()) ? at : null;
}

/**
 * The archive's lines (the stored JSON text, one per record) in host, day, part order, filtered. A part cut short by a crash yields
 * what reached it; a part that cannot be read at all is reported to `onUnreadable` and skipped.
 */
export async function* readArchive(archiveDir: string, filter: ArchiveFilter = {}, onUnreadable: (file: string, error: unknown) => void = () => undefined): AsyncGenerator<string> {
  const files: string[] = [];
  if (filter.type !== 'record') {
    const hostsDir = hostsDirOf(archiveDir);
    for (const serverId of await names(hostsDir)) {
      if (filter.serverId && serverId !== filter.serverId) continue;
      for (const day of await names(join(hostsDir, serverId))) {
        if ((filter.from && day < dayOf(filter.from)) || (filter.to && day > dayOf(filter.to))) continue;
        for (const part of await names(join(hostsDir, serverId, day))) if (part.endsWith('.ndjson.zst')) files.push(join(hostsDir, serverId, day, part));
      }
    }
  }
  if (filter.type === undefined || filter.type === 'record') {
    const recordsDir = recordsDirOf(archiveDir);
    for (const month of await names(recordsDir)) {
      for (const part of await names(join(recordsDir, month))) if (part.endsWith('.ndjson.zst')) files.push(join(recordsDir, month, part));
    }
  }
  for (const file of files) {
    try {
      for await (const line of readZstdLines(file)) {
        let entry: Record<string, unknown>;
        try {
          entry = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const kind = entry.t === 'sample' || entry.t === 'evaluation' ? entry.t : 'record';
        if (filter.type && kind !== filter.type) continue;
        if (filter.serverId && kind !== 'record' && entry.serverId !== filter.serverId) continue;
        const at = stampOf(entry);
        if (filter.from && at && at < filter.from) continue;
        if (filter.to && at && at > filter.to) continue;
        yield line;
      }
    } catch (error) {
      onUnreadable(file, error);
    }
  }
}
