import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { dayOf, enforceArchiveRetention, archiveStats, hostsDirOf, type ArchiveRetention, type ArchiveStats, type RetentionResult } from './archive-layout.js';
import type { ScanArchiveSink } from './archive-sink.js';
import { errorText, type Log } from './log.js';
import { ZstdLineWriter } from './zstd-lines.js';

/*
 * The scan archive: every sensor report and every evaluation, compressed (see README, "Archive"). One zstd stream per host per UTC
 * day and process run (a restart starts a new part, never appends to a possibly truncated frame). Writes are queued per host: report
 * handling only enqueues (a bounded queue; a full one drops the line and counts it) and never sees a failure.
 */

const MAX_QUEUED_LINES = 600;
const STATS_CACHE_MS = 30_000;

interface HostStream {
  serverId: string;
  day: string | null;
  writer: ZstdLineWriter | null;
  queue: string[];
  draining: Promise<void> | null;
  /** Parts already created today by earlier runs, so a new part never reuses a name. */
  nextPart: number;
}

export interface ScanArchiveOptions {
  /** `<dataDir>/archive` */
  dir: string;
  log: Log;
  retention: ArchiveRetention;
  now?: () => Date;
}

export class ScanArchive implements ScanArchiveSink {
  private readonly streams = new Map<string, HostStream>();
  private closed = false;
  private statsCache: { at: number; value: ArchiveStats } | null = null;
  /** Lines lost (queue full, write failed) since start. */
  dropped = 0;
  writeFailures = 0;

  constructor(private readonly options: ScanArchiveOptions) {}

  async sample(entry: Parameters<ScanArchiveSink['sample']>[0]): Promise<void> {
    this.enqueue(entry.serverId, entry.receivedAt, { t: 'sample', serverId: entry.serverId, sensorId: entry.sensorId, receivedAt: entry.receivedAt, snapshot: entry.snapshot });
  }

  async evaluation(entry: Parameters<ScanArchiveSink['evaluation']>[0]): Promise<void> {
    this.enqueue(entry.serverId, entry.at, { t: 'evaluation', serverId: entry.serverId, sensorId: entry.sensorId, at: entry.at, window: entry.window, evaluation: entry.evaluation });
  }

  private enqueue(serverId: string, at: Date, record: unknown): void {
    if (this.closed || !/^[A-Za-z0-9_-]+$/.test(serverId)) {
      this.dropped += 1;
      return;
    }
    let stream = this.streams.get(serverId);
    if (!stream) {
      stream = { serverId, day: null, writer: null, queue: [], draining: null, nextPart: 1 };
      this.streams.set(serverId, stream);
    }
    if (stream.queue.length >= MAX_QUEUED_LINES) {
      this.dropped += 1;
      return;
    }
    let line: string;
    try {
      line = JSON.stringify(record);
    } catch (error) {
      this.dropped += 1;
      this.options.log(`archive: cannot serialize a ${(record as { t: string }).t} of ${serverId}: ${errorText(error)}`);
      return;
    }
    stream.queue.push(`${dayOf(at)}\t${line}`);
    stream.draining ??= this.drain(stream).finally(() => {
      stream.draining = null;
    });
  }

  private async drain(stream: HostStream): Promise<void> {
    while (stream.queue.length > 0) {
      const item = stream.queue.shift() as string;
      const tab = item.indexOf('\t');
      const day = item.slice(0, tab);
      const line = item.slice(tab + 1);
      try {
        // A line stamped before the open day (clock skew, a late write) goes into the open part; only a later day rolls over.
        if (stream.writer && stream.day !== null && day > stream.day) await this.closeWriter(stream);
        stream.writer ??= await this.openPart(stream, day);
        await stream.writer.writeLine(line);
      } catch (error) {
        this.dropped += 1;
        this.writeFailures += 1;
        this.options.log(`archive: write for ${stream.serverId} failed, line dropped: ${errorText(error)}`);
        // The frame state is unknown after a failed write: start a new part for the next line.
        const broken = stream.writer;
        stream.writer = null;
        await broken?.abandon();
      }
    }
  }

  private async openPart(stream: HostStream, day: string): Promise<ZstdLineWriter> {
    const dir = join(hostsDirOf(this.options.dir), stream.serverId, day);
    await mkdir(dir, { recursive: true, mode: 0o750 });
    const used = (await readdir(dir)).map((name) => /^\d{6}-(\d+)\.ndjson\.zst/.exec(name)?.[1]).filter((n): n is string => n !== undefined).map(Number);
    const n = Math.max(stream.nextPart, ...used.map((u) => u + 1));
    stream.nextPart = n + 1;
    const stamp = (this.options.now?.() ?? new Date()).toISOString().slice(11, 19).replaceAll(':', '');
    const writer = await ZstdLineWriter.create(join(dir, `${stamp}-${n}.ndjson.zst`));
    stream.day = day;
    return writer;
  }

  private async closeWriter(stream: HostStream): Promise<void> {
    const writer = stream.writer;
    stream.writer = null;
    stream.day = null;
    if (!writer) return;
    try {
      await writer.close();
    } catch (error) {
      this.writeFailures += 1;
      this.options.log(`archive: closing ${writer.path} failed: ${errorText(error)}`);
    }
  }

  /** Resolves when everything queued so far is in the files. */
  async idle(): Promise<void> {
    for (const stream of this.streams.values()) while (stream.draining) await stream.draining;
  }

  /** Finishes the queued lines and ends every frame (shutdown). */
  async close(): Promise<void> {
    await this.idle();
    this.closed = true;
    for (const stream of this.streams.values()) {
      while (stream.draining) await stream.draining;
      await this.closeWriter(stream);
    }
  }

  async stats(): Promise<ArchiveStats> {
    const nowMs = Date.now();
    if (this.statsCache && nowMs - this.statsCache.at < STATS_CACHE_MS) return this.statsCache.value;
    const value = await archiveStats(this.options.dir);
    this.statsCache = { at: nowMs, value };
    return value;
  }

  /** Ends the frames of hosts that stopped reporting before today (their stream would otherwise stay open, ~20 MiB each). */
  private async closeStale(today: string): Promise<void> {
    for (const stream of this.streams.values()) {
      if (stream.draining || stream.queue.length > 0 || stream.day === null || stream.day >= today) continue;
      await this.closeWriter(stream);
    }
  }

  /** Applies the retention policy (days and bytes); never throws. */
  async enforceRetention(): Promise<RetentionResult | null> {
    try {
      const now = this.options.now?.() ?? new Date();
      await this.closeStale(dayOf(now));
      const result = await enforceArchiveRetention(this.options.dir, this.options.retention, now);
      if (result.removedDays + result.removedMonths > 0) {
        this.statsCache = null;
        this.options.log(`archive retention: removed ${result.removedDays} days and ${result.removedMonths} record months (${result.freedBytes} bytes)`);
      }
      return result;
    } catch (error) {
      this.options.log(`archive retention failed: ${errorText(error)}`);
      return null;
    }
  }
}
