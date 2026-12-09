import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { zInspectionSnapshot } from '@nyabase/common';
import { describe, expect, it } from 'vitest';
import { NyabaseAttribution, loadInventory } from '../attribution/nyabase.js';
import { defaultKbDir } from '../kb/default-dir.js';
import { loadKb } from '../kb/load.js';
import { extract, launchOf } from './extract.js';
import { runPipeline } from './run.js';
import { renderMarkdown } from './report.js';

const fixtures = join(__dirname, '../__fixtures__');
const base = JSON.parse(readFileSync(join(fixtures, 'snapshot-small.json'), 'utf8'));
const provider = new NyabaseAttribution(loadInventory(join(fixtures, 'inventory.json')));

/** The small snapshot plus sockets held by pid 100, which holds no listening socket itself (pid 110 listens on tcp/22). */
function withSockets(extra: object[]) {
  const snapshot = structuredClone(base);
  const ns = snapshot.netns.find((n: { inode: string }) => n.inode === '5001');
  ns.sockets.push(...extra);
  return zInspectionSnapshot.parse(snapshot);
}
const established = (localPort: number, remoteAddress: string, protocol = 'tcp') => ({
  protocol, localAddress: '10.0.0.2', localPort, remoteAddress, remotePort: 30000 + (localPort % 1000), state: 'ESTABLISHED', inode: String(900000 + localPort), pids: [100],
});

describe('extract: inbound sockets', () => {
  const snapshot = withSockets([
    established(22, '10.8.16.5'),
    established(55555, '203.0.113.9'),
    established(41641, '203.0.113.10'),
    established(41641, '::ffff:10.8.1.7', 'tcp6'),
  ]);
  const remotes = extract(snapshot, provider).processes.find((p) => p.pid === 100)?.remotes ?? [];

  it('marks a connection to a listening port of another process in the netns as inbound', () => {
    expect(remotes.find((r) => r.localPort === 22)).toMatchObject({ address: '10.8.16.5', inbound: true });
  });
  it('marks other connections outbound and keeps the local port', () => {
    expect(remotes.find((r) => r.localPort === 55555)).toMatchObject({ address: '203.0.113.9', inbound: false });
  });
  it('matches the base protocol: udp/41641 listens, tcp/41641 does not', () => {
    expect(remotes.filter((r) => r.localPort === 41641).map((r) => r.inbound)).toEqual([false, false]);
    const udp = extract(withSockets([established(41641, '203.0.113.10', 'udp')]), provider).processes.find((p) => p.pid === 100)?.remotes ?? [];
    expect(udp.find((r) => r.localPort === 41641)?.inbound).toBe(true);
  });
  it('normalises IPv4-mapped IPv6 peers', () => {
    expect(remotes.find((r) => r.address === '10.8.1.7')).toBeDefined();
  });
});

describe('launch clues from the cgroup', () => {
  it('reads the unit, nested Docker and login sessions, never the path', () => {
    expect(launchOf('/lxc.payload.nyc-x/system.slice/foo.service')).toEqual({ service: 'foo.service', nestedDocker: false, session: false });
    expect(launchOf('/lxc.payload.nyc-x/system.slice/docker-0123456789abcdef.scope')).toMatchObject({ service: null, nestedDocker: true });
    expect(launchOf('/lxc.payload.nyc-x/user.slice/user-1000.slice/session-12.scope')).toMatchObject({ session: true });
    expect(launchOf('/lxc.payload.nyc-x/init.scope')).toEqual({ service: null, nestedDocker: false, session: false });
  });
});

describe('report: triage', () => {
  const loaded = loadKb(defaultKbDir());
  const result = runPipeline({ snapshot: withSockets([established(22, '10.8.16.5')]), loaded, provider, now: new Date('2026-12-09T00:00:00Z') });
  it('counts statuses and gives every undecided group a triage', () => {
    const { triage, undecided } = result.report.counts;
    expect(triage.auto + triage.unclaimed + triage.flagged).toBe(undecided);
    expect(result.report.undecided.every((g) => g.triage.profile.length > 0)).toBe(true);
  });
  it('renders status, flags and clues', () => {
    const text = renderMarkdown(result.report);
    expect(text).toContain('自动归类');
    expect(text).toMatch(/分诊：/);
  });
});

describe('extract: pid reuse inside an evaluation window', () => {
  it('resolves the ancestry through the live process, not the dead one with the same pid', () => {
    const snapshot = structuredClone(base);
    const child = snapshot.processes.find((p: { pid: number }) => p.pid === 130);
    const live = snapshot.processes.find((p: { pid: number }) => p.pid === child.ppid);
    const dead = { ...structuredClone(live), startTicks: '1', comm: 'deadparent', exited: true };
    // The dead one is listed after the live one, as a merged window lists exited processes.
    snapshot.processes.push(dead);
    const ancestry = extract(zInspectionSnapshot.parse(snapshot), provider).processes.find((p) => p.pid === 130)?.ancestry ?? [];
    expect(ancestry[0]).toBe(live.comm);
    expect(ancestry).not.toContain('deadparent');
  });
});
