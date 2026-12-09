import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

/*
 * `<dataDir>/archive/hosts/<serverId>/<YYYY-MM-DD>/<HHMMSS>-<n>.ndjson.zst` (reports and evaluations, one zstd frame per host per day
 * and process run) and `<dataDir>/archive/records/<YYYY-MM>/<stamp>-<n>.ndjson.zst` (rows deleted by the prunes). Days are UTC.
 */

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const PART_RE = /\.ndjson\.zst$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export function dayOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function monthOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}

export function hostsDirOf(archiveDir: string): string {
  return join(archiveDir, 'hosts');
}

export function recordsDirOf(archiveDir: string): string {
  return join(archiveDir, 'records');
}

export interface ArchiveUnit {
  path: string;
  bytes: number;
  files: number;
}

async function namesIn(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

async function measure(dir: string): Promise<ArchiveUnit> {
  const unit: ArchiveUnit = { path: dir, bytes: 0, files: 0 };
  for (const name of await namesIn(dir)) {
    const info = await stat(join(dir, name)).catch(() => null);
    if (!info?.isFile()) continue;
    unit.bytes += info.size;
    if (PART_RE.test(name)) unit.files += 1;
  }
  return unit;
}

export interface ArchiveListing {
  /** serverId -> day -> unit */
  hosts: Map<string, Map<string, ArchiveUnit>>;
  /** month -> unit */
  records: Map<string, ArchiveUnit>;
}

export async function listArchive(archiveDir: string): Promise<ArchiveListing> {
  const listing: ArchiveListing = { hosts: new Map(), records: new Map() };
  const hostsDir = hostsDirOf(archiveDir);
  for (const serverId of await namesIn(hostsDir)) {
    const days = new Map<string, ArchiveUnit>();
    for (const day of (await namesIn(join(hostsDir, serverId))).filter((n) => DAY_RE.test(n)).sort()) days.set(day, await measure(join(hostsDir, serverId, day)));
    if (days.size > 0) listing.hosts.set(serverId, days);
  }
  const recordsDir = recordsDirOf(archiveDir);
  for (const month of (await namesIn(recordsDir)).filter((n) => MONTH_RE.test(n)).sort()) listing.records.set(month, await measure(join(recordsDir, month)));
  return listing;
}

export interface ArchiveStats {
  totalBytes: number;
  /** The oldest day (or record month's first day) kept, or null when the archive is empty. */
  oldestDay: string | null;
  hosts: { serverId: string; bytes: number; days: { day: string; bytes: number; files: number }[] }[];
  records: { month: string; bytes: number; files: number }[];
}

export async function archiveStats(archiveDir: string): Promise<ArchiveStats> {
  const listing = await listArchive(archiveDir);
  let totalBytes = 0;
  let oldest: string | null = null;
  const note = (day: string): void => {
    if (oldest === null || day < oldest) oldest = day;
  };
  const hosts = [...listing.hosts].sort(([a], [b]) => a.localeCompare(b)).map(([serverId, days]) => {
    let bytes = 0;
    const rows = [...days].map(([day, unit]) => {
      bytes += unit.bytes;
      note(day);
      return { day, bytes: unit.bytes, files: unit.files };
    });
    totalBytes += bytes;
    return { serverId, bytes, days: rows };
  });
  const records = [...listing.records].map(([month, unit]) => {
    totalBytes += unit.bytes;
    note(`${month}-01`);
    return { month, bytes: unit.bytes, files: unit.files };
  });
  return { totalBytes, oldestDay: oldest, hosts, records };
}

export interface ArchiveRetention {
  retentionDays: number;
  maxBytes: number;
}

export interface RetentionResult {
  removedDays: number;
  removedMonths: number;
  freedBytes: number;
}

/**
 * Removes whole days (every host's directory of that day) and whole record months, oldest first, until nothing is older than
 * `retentionDays` and the archive fits `maxBytes`. Today (UTC) and the current record month are never removed.
 */
export async function enforceArchiveRetention(archiveDir: string, policy: ArchiveRetention, now: Date): Promise<RetentionResult> {
  const listing = await listArchive(archiveDir);
  const today = dayOf(now);
  const currentMonth = monthOf(now);
  const cutoffDay = dayOf(new Date(now.getTime() - policy.retentionDays * DAY_MS));
  // A record month is old when its last day is before the cutoff.
  const monthEnd = (month: string): string => {
    const [y, m] = month.split('-').map(Number) as [number, number];
    return dayOf(new Date(Date.UTC(y, m, 0)));
  };

  interface Removable { date: string; paths: ArchiveUnit[]; kind: 'day' | 'month' }
  const removable = new Map<string, Removable>();
  let total = 0;
  for (const days of listing.hosts.values()) {
    for (const [day, unit] of days) {
      total += unit.bytes;
      if (day === today) continue;
      const entry = removable.get(`d${day}`) ?? { date: day, paths: [], kind: 'day' as const };
      entry.paths.push(unit);
      removable.set(`d${day}`, entry);
    }
  }
  for (const [month, unit] of listing.records) {
    total += unit.bytes;
    if (month === currentMonth) continue;
    removable.set(`m${month}`, { date: monthEnd(month), paths: [unit], kind: 'month' });
  }
  const result: RetentionResult = { removedDays: 0, removedMonths: 0, freedBytes: 0 };
  for (const entry of [...removable.values()].sort((a, b) => a.date.localeCompare(b.date))) {
    if (!(entry.date < cutoffDay) && total <= policy.maxBytes) break;
    for (const unit of entry.paths) {
      await rm(unit.path, { recursive: true, force: true });
      total -= unit.bytes;
      result.freedBytes += unit.bytes;
    }
    if (entry.kind === 'day') result.removedDays += 1;
    else result.removedMonths += 1;
  }
  // Empty host directories left behind.
  const hostsDir = hostsDirOf(archiveDir);
  for (const serverId of await namesIn(hostsDir)) {
    if ((await namesIn(join(hostsDir, serverId))).length === 0) await rm(join(hostsDir, serverId), { recursive: true, force: true });
  }
  return result;
}
