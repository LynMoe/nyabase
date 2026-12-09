import { join } from 'node:path';
import { UsageError, stringOption, type Command } from '../cli-args.js';
import { archiveStats } from '../service/archive-layout.js';
import { readArchive, type ArchiveFilter, type ArchiveType } from '../service/archive-reader.js';
import { loadConfig } from '../service/config.js';
import { formatBytes } from '@nyabase/common';

function archiveDir(args: Parameters<Command['run']>[0]): string {
  const dir = stringOption(args, 'dir');
  if (dir) return dir;
  const config = stringOption(args, 'config');
  if (!config) throw new UsageError('give --config FILE (the archive is <dataDir>/archive) or --dir DIR');
  return join(loadConfig(config).dataDir, 'archive');
}

function dateOption(args: Parameters<Command['run']>[0], name: string): Date | undefined {
  const raw = stringOption(args, name);
  if (raw === undefined) return undefined;
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) throw new UsageError(`--${name} must be an ISO date or time`);
  return at;
}

/** `archive read` prints the archived lines as NDJSON; `archive stats` prints bytes per host and day. */
export const archiveCommand: Command = {
  summary: 'read the compressed scan archive (reports, evaluations, pruned records) or show its size',
  usage: 'archive read|stats [--config FILE | --dir DIR] [--server ID] [--from ISO] [--to ISO] [--type sample|evaluation|record]',
  options: { config: 'string', dir: 'string', server: 'string', from: 'string', to: 'string', type: 'string' },
  async run(args, io) {
    const [action] = args.positional;
    const dir = archiveDir(args);
    if (action === 'stats') {
      const stats = await archiveStats(dir);
      io.out(`archive ${dir}: ${formatBytes(stats.totalBytes)} (${stats.totalBytes} bytes), oldest day ${stats.oldestDay ?? '-'}`);
      for (const host of stats.hosts) {
        io.out(`host ${host.serverId}: ${formatBytes(host.bytes)}, ${host.days.length} days`);
        for (const day of host.days) io.out(`  ${day.day}  ${day.bytes} bytes  ${day.files} parts`);
      }
      for (const month of stats.records) io.out(`records ${month.month}: ${month.bytes} bytes  ${month.files} parts`);
      return 0;
    }
    if (action !== 'read') throw new UsageError('expected: read | stats');
    const type = stringOption(args, 'type');
    if (type !== undefined && type !== 'sample' && type !== 'evaluation' && type !== 'record') throw new UsageError('--type must be sample, evaluation or record');
    const filter: ArchiveFilter = {};
    const server = stringOption(args, 'server');
    const from = dateOption(args, 'from');
    const to = dateOption(args, 'to');
    if (server) filter.serverId = server;
    if (from) filter.from = from;
    if (to) filter.to = to;
    if (type) filter.type = type as ArchiveType;
    for await (const line of readArchive(dir, filter, (file, error) => io.err(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`))) io.out(line);
    return 0;
  },
};
