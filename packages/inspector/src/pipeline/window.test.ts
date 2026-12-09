import type { InspectionProcess, InspectionSnapshot, InspectionSocket } from '@nyabase/common';
import { describe, expect, it } from 'vitest';
import { MAX_WINDOW_ERRORS, MAX_WINDOW_PROCESSES_PER_CGROUP, MAX_WINDOW_SOCKETS_PER_NETNS, mergeSnapshots, mergeWindows, startsNewWindow } from './window.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function proc(pid: number, startTicks: string, extra: Partial<InspectionProcess> = {}): InspectionProcess {
  return {
    pid, ppid: 1, startTicks, uid: 1000, comm: `p${pid}`, argv: [`p${pid}`], argvTruncated: false,
    exe: { path: `/usr/bin/p${pid}`, dev: '1', ino: String(pid), size: 10, mtimeSec: 1, deleted: false, memfd: false, sha256: SHA_A, error: null },
    cgroup: '/lxc.payload.nyc-x', netns: '100', mntns: '200', state: 'S', threads: 1, utimeTicks: 0, stimeTicks: 0, rssBytes: 1, libraries: [], ...extra,
  };
}

function socket(localPort: number, extra: Partial<InspectionSocket> = {}): InspectionSocket {
  return { protocol: 'tcp', localAddress: '192.0.2.10', localPort, remoteAddress: '198.51.100.7', remotePort: 443, state: 'ESTABLISHED', inode: String(localPort), pids: [1], ...extra };
}

function snap(takenAt: string, parts: Partial<InspectionSnapshot> = {}): InspectionSnapshot {
  return {
    version: 1, takenAt, host: { hostname: 'h', bootId: 'boot-1', kernel: 'k', sensorVersion: 's', clockTicks: 100 },
    processes: [], netns: [], truncated: [], errors: [], ...parts,
  };
}

describe('mergeSnapshots', () => {
  it('starts a window of one sample', () => {
    const w = mergeSnapshots(null, snap('2026-12-09T00:00:00Z', { processes: [proc(1, '10')] }));
    expect(w.window).toEqual({ from: '2026-12-09T00:00:00Z', samples: 1 });
    expect(w.processes[0]?.exited).toBeUndefined();
  });

  it('keeps a process that left and marks it exited; the newest record wins', () => {
    const w1 = mergeSnapshots(null, snap('2026-12-09T00:00:00Z', { processes: [proc(1, '10', { rssBytes: 5 }), proc(2, '20')] }));
    const w2 = mergeSnapshots(w1, snap('2026-12-09T00:01:00Z', { processes: [proc(1, '10', { rssBytes: 9 })] }));
    expect(w2.takenAt).toBe('2026-12-09T00:01:00Z');
    expect(w2.window).toEqual({ from: '2026-12-09T00:00:00Z', samples: 2 });
    expect(w2.processes.map((p) => [p.pid, p.exited ?? false, p.rssBytes])).toEqual([[1, false, 9], [2, true, 1]]);
    // Stays exited in later merges; the same pid with another start time is a different process.
    const w3 = mergeSnapshots(w2, snap('2026-12-09T00:02:00Z', { processes: [proc(1, '10'), proc(2, '99')] }));
    expect(w3.processes.map((p) => [p.pid, p.startTicks, p.exited ?? false])).toEqual([[1, '10', false], [2, '99', false], [2, '20', true]]);
    expect(w3.window?.samples).toBe(3);
  });

  it('never replaces a known sha256 by null', () => {
    const w1 = mergeSnapshots(null, snap('2026-12-09T00:00:00Z', { processes: [proc(1, '10')] }));
    const failed = proc(1, '10');
    failed.exe = { ...(failed.exe as NonNullable<InspectionProcess['exe']>), sha256: null, error: 'vanished' };
    const w2 = mergeSnapshots(w1, snap('2026-12-09T00:01:00Z', { processes: [failed] }));
    expect(w2.processes[0]?.exe).toMatchObject({ sha256: SHA_A, error: null });
    const noExe = mergeSnapshots(w1, snap('2026-12-09T00:01:00Z', { processes: [proc(1, '10', { exe: null })] }));
    expect(noExe.processes[0]?.exe?.sha256).toBe(SHA_A);
    // A different hash is the newer truth.
    const w3 = mergeSnapshots(w1, snap('2026-12-09T00:01:00Z', { processes: [proc(1, '10', { exe: { ...(proc(1, '10').exe as NonNullable<InspectionProcess['exe']>), sha256: SHA_B } })] }));
    expect(w3.processes[0]?.exe?.sha256).toBe(SHA_B);
  });

  it('unions sockets, takes the newest state and unions pids', () => {
    const w1 = mergeSnapshots(null, snap('2026-12-09T00:00:00Z', {
      netns: [{ inode: '100', interfaces: [{ name: 'a', rxBytes: 1, txBytes: 1, rxPackets: 1, txPackets: 1 }], sockets: [socket(1, { state: 'SYN_SENT', pids: [5] }), socket(2)] }],
    }));
    const w2 = mergeSnapshots(w1, snap('2026-12-09T00:01:00Z', {
      netns: [{ inode: '100', interfaces: [{ name: 'b', rxBytes: 2, txBytes: 2, rxPackets: 2, txPackets: 2 }], sockets: [socket(1, { pids: [3] }), socket(3)] }, { inode: '101', interfaces: [], sockets: [] }],
    }));
    const ns = w2.netns.find((n) => n.inode === '100');
    expect(ns?.interfaces.map((i) => i.name)).toEqual(['b']);
    expect(ns?.sockets.map((s) => [s.localPort, s.state, s.pids])).toEqual([[1, 'ESTABLISHED', [3, 5]], [3, 'ESTABLISHED', [1]], [2, 'ESTABLISHED', [1]]]);
    expect(w2.netns.map((n) => n.inode)).toEqual(['100', '101']);
    // A namespace gone from the newest sample is kept with what it had.
    const w3 = mergeSnapshots(w2, snap('2026-12-09T00:02:00Z'));
    expect(w3.netns.map((n) => n.inode)).toEqual(['100', '101']);
  });

  it('caps sockets per namespace keeping the newest sample first', () => {
    const many = (from: number, count: number): InspectionSocket[] => Array.from({ length: count }, (_, i) => socket(from + i));
    const w1 = mergeSnapshots(null, snap('2026-12-09T00:00:00Z', { netns: [{ inode: '100', interfaces: [], sockets: many(10_000, MAX_WINDOW_SOCKETS_PER_NETNS) }] }));
    const w2 = mergeSnapshots(w1, snap('2026-12-09T00:01:00Z', { netns: [{ inode: '100', interfaces: [], sockets: many(1, 10) }] }));
    const sockets = w2.netns[0]?.sockets ?? [];
    expect(sockets).toHaveLength(MAX_WINDOW_SOCKETS_PER_NETNS);
    expect(sockets.slice(0, 10).map((s) => s.localPort)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(sockets[10]?.localPort).toBe(10_000);
    expect(sockets.at(-1)?.localPort).toBe(10_000 + MAX_WINDOW_SOCKETS_PER_NETNS - 11);
    expect(w2.truncated.some((t) => t.includes('capped'))).toBe(true);
  });

  it('unions truncated and caps deduplicated errors', () => {
    const e = (n: number) => ({ scope: `s${n}`, message: 'm' });
    const w1 = mergeSnapshots(null, snap('2026-12-09T00:00:00Z', { truncated: ['processes'], errors: [e(1), e(2)] }));
    const w2 = mergeSnapshots(w1, snap('2026-12-09T00:01:00Z', { truncated: ['processes', 'libraries'], errors: [e(2), e(3)] }));
    expect(w2.truncated).toEqual(['processes', 'libraries']);
    expect(w2.errors.map((x) => x.scope)).toEqual(['s2', 's3', 's1']);
    const flood = mergeSnapshots(w2, snap('2026-12-09T00:02:00Z', { errors: Array.from({ length: 600 }, (_, i) => e(100 + i)) }));
    expect(flood.errors).toHaveLength(MAX_WINDOW_ERRORS);
  });

  it('a different boot id starts a new window', () => {
    const w = mergeSnapshots(null, snap('2026-12-09T00:00:00Z'));
    expect(startsNewWindow(null, snap('2026-12-09T00:01:00Z'))).toBe(false);
    expect(startsNewWindow(w, snap('2026-12-09T00:01:00Z'))).toBe(false);
    expect(startsNewWindow(w, snap('2026-12-09T00:01:00Z', { host: { ...w.host, bootId: 'boot-2' } }))).toBe(true);
  });

  it('caps exited processes per container (live ones first, newest exits first) and records the cut', () => {
    const many = (from: number, count: number, cgroup: string): InspectionProcess[] => Array.from({ length: count }, (_, i) => proc(from + i, String(from + i), { cgroup }));
    const w1 = mergeSnapshots(null, snap('2026-12-09T00:00:00Z', { processes: [...many(1, 3000, '/lxc.payload.nyc-a/x'), ...many(5000, 5, '/lxc.payload.nyc-b/x')] }));
    const w2 = mergeSnapshots(w1, snap('2026-12-09T00:01:00Z', { processes: [proc(9000, '9000', { cgroup: '/lxc.payload.nyc-a/x' })] }));
    const a = w2.processes.filter((p) => p.cgroup.includes('nyc-a'));
    expect(a).toHaveLength(MAX_WINDOW_PROCESSES_PER_CGROUP);
    expect(a[0]?.exited).toBeUndefined();
    expect(a.slice(1).every((p) => p.exited)).toBe(true);
    expect(w2.processes.filter((p) => p.cgroup.includes('nyc-b'))).toHaveLength(5);
    expect(w2.truncated.some((t) => t.includes('exited processes capped'))).toBe(true);
    // The live sample itself is never cut.
    const w3 = mergeSnapshots(null, snap('2026-12-09T00:00:00Z', { processes: many(1, 3000, '/lxc.payload.nyc-a/x') }));
    expect(w3.processes).toHaveLength(3000);
  });

  it('mergeWindows folds a newer window into an older one and keeps exits', () => {
    const older = mergeSnapshots(mergeSnapshots(null, snap('2026-12-09T00:00:00Z', { processes: [proc(1, '1'), proc(2, '2')] })), snap('2026-12-09T00:01:00Z', { processes: [proc(1, '1')] }));
    const newer = mergeSnapshots(mergeSnapshots(null, snap('2026-12-09T00:02:00Z', { processes: [proc(1, '1'), proc(3, '3')] })), snap('2026-12-09T00:03:00Z', { processes: [proc(1, '1')] }));
    const both = mergeWindows(older, newer);
    expect(both.window).toEqual({ from: '2026-12-09T00:00:00Z', samples: 4 });
    expect(both.takenAt).toBe('2026-12-09T00:03:00Z');
    expect(both.processes.map((p) => [p.pid, p.exited ?? false]).sort()).toEqual([[1, false], [2, true], [3, true]]);
  });
});
