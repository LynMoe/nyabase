import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InspectionSnapshot } from '@nyabase/common';
import { main } from '../cli.js';
import { ScanArchive } from '../service/archive.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) } };
}

describe('inspector archive', () => {
  it('reads the archive as NDJSON with filters and reports its size per host and day', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'archive-cli-'));
    dirs.push(dir);
    const archive = new ScanArchive({ dir, log: () => undefined, retention: { retentionDays: 365, maxBytes: 1 << 30 } });
    const snapshot = { host: { hostname: 'h' }, processes: [] } as unknown as InspectionSnapshot;
    await archive.sample({ serverId: 'srv-a', sensorId: 's', receivedAt: new Date('2026-12-08T10:00:00Z'), snapshot });
    await archive.sample({ serverId: 'srv-a', sensorId: 's', receivedAt: new Date('2026-12-08T11:00:00Z'), snapshot });
    await archive.close();

    const all = io();
    expect(await main(['archive', 'read', '--dir', dir], all.io)).toBe(0);
    expect(all.out).toHaveLength(2);
    const later = io();
    expect(await main(['archive', 'read', '--dir', dir, '--server', 'srv-a', '--from', '2026-12-08T10:30:00Z', '--type', 'sample'], later.io)).toBe(0);
    expect(later.out.map((l) => (JSON.parse(l) as { receivedAt: string }).receivedAt)).toEqual(['2026-12-08T11:00:00.000Z']);

    const stats = io();
    expect(await main(['archive', 'stats', '--dir', dir], stats.io)).toBe(0);
    expect(stats.out[0]).toContain('oldest day 2026-12-08');
    expect(stats.out.join('\n')).toContain('host srv-a');

    expect(await main(['archive', 'read'], io().io)).toBe(2);
    expect(await main(['archive', 'read', '--dir', dir, '--type', 'nope'], io().io)).toBe(2);
    expect(await main(['archive', 'frob', '--dir', dir], io().io)).toBe(2);
  });
});
