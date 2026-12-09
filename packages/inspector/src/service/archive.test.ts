import { mkdtempSync, readdirSync, rmSync, statSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InspectionSnapshot } from '@nyabase/common';
import type { HostEvaluation } from '../store/db.js';
import { archiveStats, enforceArchiveRetention } from './archive-layout.js';
import { RecordsArchive } from './archive-records.js';
import { readArchive } from './archive-reader.js';
import { ScanArchive } from './archive.js';
import { readZstdLines, writeZstdFileAtomically, ZstdLineWriter } from './zstd-lines.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'archive-'));
  dirs.push(dir);
  return dir;
}
async function collect(iterable: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const line of iterable) out.push(line);
  return out;
}

const snapshotOf = (n: number): InspectionSnapshot => ({ host: { hostname: `host-${n}`, bootId: 'boot' }, processes: [{ pid: n, argv: ['/bin/sleep', `${n}`, 'é中'] }] }) as unknown as InspectionSnapshot;
const evaluationOf = (n: number): HostEvaluation => ({ counts: { workloads: n, processes: n } }) as unknown as HostEvaluation;

describe('zstd line files', () => {
  it('round-trips lines (multi-byte text included) and reads a part whose writer never closed', async () => {
    const dir = tmp();
    const closed = await ZstdLineWriter.create(join(dir, 'a.zst'));
    const lines = Array.from({ length: 50 }, (_, i) => JSON.stringify({ i, text: `行${i}`.repeat(20) }));
    for (const line of lines) await closed.writeLine(line);
    await closed.close();
    expect(await collect(readZstdLines(join(dir, 'a.zst')))).toEqual(lines);

    const crashed = await ZstdLineWriter.create(join(dir, 'b.zst'));
    for (const line of lines.slice(0, 10)) await crashed.writeLine(line);
    // No close: the frame has no end, as after a kill -9.
    expect(await collect(readZstdLines(join(dir, 'b.zst')))).toEqual(lines.slice(0, 10));
    await crashed.abandon();
  });

  it('tolerates a truncated final frame: everything before the cut is read, a partial line is dropped', async () => {
    const dir = tmp();
    const file = join(dir, 'c.zst');
    const writer = await ZstdLineWriter.create(file);
    const lines = Array.from({ length: 20 }, (_, i) => JSON.stringify({ i, pad: Math.random().toString(36).repeat(30) }));
    for (const line of lines) await writer.writeLine(line);
    await writer.close();
    const size = statSync(file).size;
    truncateSync(file, size - 40);
    const read = await collect(readZstdLines(file));
    expect(read.length).toBeGreaterThan(0);
    expect(read.length).toBeLessThanOrEqual(lines.length);
    expect(read).toEqual(lines.slice(0, read.length));
    for (const line of read) expect(() => JSON.parse(line)).not.toThrow();
  });

  it('refuses a file that is not zstd, and never overwrites a part', async () => {
    const dir = tmp();
    await writeZstdFileAtomically(join(dir, 'ok.zst'), ['{"a":1}']);
    await expect(ZstdLineWriter.create(join(dir, 'ok.zst'))).rejects.toThrow(/EEXIST/);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'junk.zst'), 'not zstd at all');
    await expect(collect(readZstdLines(join(dir, 'junk.zst')))).rejects.toThrow();
  });
});

describe('ScanArchive', () => {
  const retention = { retentionDays: 365, maxBytes: 1 << 30 };

  it('writes samples and evaluations per host and day, rolls over at UTC midnight, starts a new part after a restart', async () => {
    const dir = tmp();
    const logs: string[] = [];
    const archive = new ScanArchive({ dir, log: (m) => logs.push(m), retention });
    const window = { from: '2026-12-08T23:58:00.000Z', to: '2026-12-08T23:59:00.000Z', samples: 2 };
    await archive.sample({ serverId: 'srv-a', sensorId: 's1', receivedAt: new Date('2026-12-08T23:58:30Z'), snapshot: snapshotOf(1) });
    await archive.sample({ serverId: 'srv-b', sensorId: 's2', receivedAt: new Date('2026-12-08T23:58:40Z'), snapshot: snapshotOf(2) });
    await archive.evaluation({ serverId: 'srv-a', sensorId: 's1', at: new Date('2026-12-08T23:59:30Z'), window, evaluation: evaluationOf(1) });
    await archive.sample({ serverId: 'srv-a', sensorId: 's1', receivedAt: new Date('2026-12-09T00:00:10Z'), snapshot: snapshotOf(3) });
    await archive.idle();
    expect(readdirSync(join(dir, 'hosts', 'srv-a')).sort()).toEqual(['2026-12-08', '2026-12-09']);
    expect(readdirSync(join(dir, 'hosts', 'srv-a', '2026-12-08'))).toHaveLength(1);
    await archive.close();

    const second = new ScanArchive({ dir, log: (m) => logs.push(m), retention });
    await second.sample({ serverId: 'srv-a', sensorId: 's1', receivedAt: new Date('2026-12-09T08:00:00Z'), snapshot: snapshotOf(4) });
    await second.close();
    expect(readdirSync(join(dir, 'hosts', 'srv-a', '2026-12-09'))).toHaveLength(2);

    const all = (await collect(readArchive(dir))).map((l) => JSON.parse(l) as { t: string; serverId: string });
    expect(all.filter((e) => e.serverId === 'srv-a').map((e) => e.t)).toEqual(['sample', 'evaluation', 'sample', 'sample']);
    const first = JSON.parse((await collect(readArchive(dir, { serverId: 'srv-a', type: 'sample' })))[0] as string) as { snapshot: InspectionSnapshot };
    expect(first.snapshot).toEqual(snapshotOf(1));
    expect((await collect(readArchive(dir, { type: 'evaluation' })))).toHaveLength(1);
    expect(await collect(readArchive(dir, { serverId: 'srv-b', from: new Date('2026-12-09T00:00:00Z') }))).toHaveLength(0);
    expect(await collect(readArchive(dir, { serverId: 'srv-a', from: new Date('2026-12-09T00:00:00Z'), to: new Date('2026-12-09T01:00:00Z') }))).toHaveLength(1);
    expect(logs).toEqual([]);
  });

  it('drops (and counts) lines when the queue is full or the host id is unusable, and never throws', async () => {
    const dir = tmp();
    const archive = new ScanArchive({ dir, log: () => undefined, retention });
    await archive.sample({ serverId: '../escape', sensorId: 's', receivedAt: new Date(), snapshot: snapshotOf(1) });
    expect(archive.dropped).toBe(1);
    await archive.close();
    await archive.sample({ serverId: 'late', sensorId: 's', receivedAt: new Date(), snapshot: snapshotOf(1) });
    expect(archive.dropped).toBe(2);
  });

  it('stats report bytes per host and day, the archive size and its oldest day', async () => {
    const dir = tmp();
    const archive = new ScanArchive({ dir, log: () => undefined, retention });
    await archive.sample({ serverId: 'srv-a', sensorId: 's', receivedAt: new Date('2026-12-07T10:00:00Z'), snapshot: snapshotOf(1) });
    await archive.sample({ serverId: 'srv-a', sensorId: 's', receivedAt: new Date('2026-12-08T10:00:00Z'), snapshot: snapshotOf(2) });
    await archive.close();
    const stats = await archiveStats(dir);
    expect(stats.oldestDay).toBe('2026-12-07');
    expect(stats.hosts[0]?.days.map((d) => d.day)).toEqual(['2026-12-07', '2026-12-08']);
    expect(stats.totalBytes).toBe(stats.hosts[0]?.bytes);
    expect(stats.totalBytes).toBeGreaterThan(0);
  });
});

describe('archive retention', () => {
  async function fill(dir: string): Promise<void> {
    const archive = new ScanArchive({ dir, log: () => undefined, retention: { retentionDays: 365, maxBytes: 1 << 30 } });
    for (let d = 1; d <= 10; d += 1) {
      const day = `2026-12-${String(d).padStart(2, '0')}`;
      for (const serverId of ['srv-a', 'srv-b']) await archive.sample({ serverId, sensorId: 's', receivedAt: new Date(`${day}T12:00:00Z`), snapshot: snapshotOf(d) });
    }
    await archive.close();
  }

  it('removes whole days older than retentionDays, every host together, never today', async () => {
    const dir = tmp();
    await fill(dir);
    const result = await enforceArchiveRetention(dir, { retentionDays: 3, maxBytes: 1 << 30 }, new Date('2026-12-10T06:00:00Z'));
    expect(result.removedDays).toBe(6);
    const stats = await archiveStats(dir);
    expect(stats.hosts.map((h) => h.days.map((d) => d.day))).toEqual([['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10'], ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10']]);
  });

  it('removes the oldest days until the size fits maxBytes, but keeps today even when it alone is over', async () => {
    const dir = tmp();
    await fill(dir);
    const before = await archiveStats(dir);
    const perDay = before.totalBytes / 10;
    const result = await enforceArchiveRetention(dir, { retentionDays: 365, maxBytes: Math.floor(perDay * 3.5) }, new Date('2026-12-10T06:00:00Z'));
    const after = await archiveStats(dir);
    expect(after.totalBytes).toBeLessThanOrEqual(perDay * 3.5);
    expect(result.removedDays).toBeGreaterThanOrEqual(6);
    expect(after.hosts[0]?.days.at(-1)?.day).toBe('2026-12-10');
    expect(after.oldestDay! > '2026-12-01').toBe(true);

    const tiny = await enforceArchiveRetention(dir, { retentionDays: 365, maxBytes: 1 }, new Date('2026-12-10T06:00:00Z'));
    expect(tiny.removedDays).toBeGreaterThan(0);
    expect((await archiveStats(dir)).hosts.map((h) => h.days.map((d) => d.day))).toEqual([['2026-12-10'], ['2026-12-10']]);
  });

  it('removes record months older than the retention and keeps the current one', async () => {
    const dir = tmp();
    const records = new RecordsArchive(dir);
    await records.archive('finding', [{ id: 1 }], new Date('2026-01-15T00:00:00Z'));
    await records.archive('finding', [{ id: 2 }], new Date('2026-12-05T00:00:00Z'));
    const result = await enforceArchiveRetention(dir, { retentionDays: 30, maxBytes: 1 << 30 }, new Date('2026-12-10T00:00:00Z'));
    expect(result.removedMonths).toBe(1);
    expect((await archiveStats(dir)).records.map((r) => r.month)).toEqual(['2026-12']);
  });
});

describe('RecordsArchive', () => {
  it('writes each batch as a complete part named for the month, never reusing a name', async () => {
    const dir = tmp();
    const records = new RecordsArchive(dir);
    const at = new Date('2026-12-09T10:20:30Z');
    await records.archive('binary', [{ sha256: 'a', facts: { x: 1 } }, { sha256: 'b' }], at);
    await records.archive('finding', [{ id: 'f1' }], at);
    await records.archive('finding', [], at);
    const parts = readdirSync(join(dir, 'records', '2026-12'));
    expect(parts).toHaveLength(2);
    expect(parts.some((p) => p.endsWith('.tmp'))).toBe(false);
    const lines = (await collect(readArchive(dir, { type: 'record' }))).map((l) => JSON.parse(l) as { t: string; prunedAt: string; row: Record<string, unknown> });
    expect(lines.map((l) => l.t).sort()).toEqual(['binary', 'binary', 'finding']);
    expect(lines[0]?.prunedAt).toBe(at.toISOString());
    expect(lines.find((l) => l.t === 'binary')?.row).toEqual({ sha256: 'a', facts: { x: 1 } });
  });

  it('fails (and leaves nothing behind) when it cannot write', async () => {
    const dir = tmp();
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'records'), 'a file where the directory should be');
    await expect(new RecordsArchive(dir).archive('finding', [{ id: 1 }], new Date())).rejects.toThrow();
  });
});
