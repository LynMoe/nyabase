import type { InspectionNetns, InspectionProcess, InspectionSnapshot, InspectionSocket } from '@nyabase/common';

/*
 * Evaluation windows: the sensor reports every minute, the inspector evaluates a host once per `evaluation.intervalSeconds`
 * on the merge of every report received since the previous evaluation, so nothing a sample saw is lost.
 *
 * `mergeSnapshots(window, sample)` folds one newer sample into the window (a snapshot with `window` set):
 *  - processes are keyed by (pid, startTicks). The newest record wins, except that a non-null `exe.sha256` is never replaced by
 *    null (a hash that failed this time stays known). A process absent from the newest sample is kept and marked `exited`.
 *    Caveat: a process that execs another binary keeps its pid and start time, so the newest sample's executable wins.
 *  - network namespaces are keyed by inode; interfaces come from the newest sample that has the namespace; sockets are the union
 *    keyed by (protocol, local, remote, inode) with the newest state and the union of `pids`, capped per namespace with the
 *    newest sample's sockets first, then older ones newest-first.
 *    Caveat: socket pids carry no start time, so a pid reused inside one window can attribute an old socket to the new process.
 *  - `truncated` and `errors` are unions (errors capped).
 * `takenAt` and `host` are the newest sample's. A sample from another boot does not merge: `startsNewWindow` says so and the
 * caller closes (evaluates) the current window first.
 */

export const MAX_WINDOW_SOCKETS_PER_NETNS = 4096;
export const MAX_WINDOW_ERRORS = 500;
/** The sensor's own caps (16384 processes, 2048 per container cgroup) bound what one sample lists; exited processes may not push a window past them. */
export const MAX_WINDOW_PROCESSES = 16384;
export const MAX_WINDOW_PROCESSES_PER_CGROUP = 2048;

export function startsNewWindow(window: InspectionSnapshot | null, sample: InspectionSnapshot): boolean {
  return window !== null && window.host.bootId !== sample.host.bootId;
}

const processKey = (p: Pick<InspectionProcess, 'pid' | 'startTicks'>): string => `${p.pid}@${p.startTicks}`;

function mergeProcess(fresh: InspectionProcess, old: InspectionProcess | undefined): InspectionProcess {
  const current = { ...fresh };
  delete current.exited;
  const oldSha = old?.exe?.sha256 ?? null;
  if (oldSha === null || current.exe?.sha256 != null) return current;
  const exe = current.exe
    ? { ...current.exe, sha256: oldSha, size: old?.exe?.size ?? current.exe.size, error: null }
    : old?.exe ?? null;
  return { ...current, exe };
}

const cgroupRoot = (p: InspectionProcess): string => p.cgroup.split('/')[1] ?? '';

/** Live processes (the newest sample's, never cut) first, then the ones that exited, newest exit first, within the caps; `capped` when exited ones were dropped. */
function mergeProcesses(window: readonly InspectionProcess[], sample: readonly InspectionProcess[]): { processes: InspectionProcess[]; capped: boolean } {
  const old = new Map(window.map((p) => [processKey(p), p]));
  const seen = new Set<string>();
  const out: InspectionProcess[] = [];
  for (const p of sample) {
    const key = processKey(p);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(mergeProcess(p, old.get(key)));
  }
  const perCgroup = new Map<string, number>();
  for (const p of out) perCgroup.set(cgroupRoot(p), (perCgroup.get(cgroupRoot(p)) ?? 0) + 1);
  let capped = false;
  // `window` lists its live processes before its exited ones, so the ones that just exited come before the older exits.
  for (const p of window) {
    if (seen.has(processKey(p))) continue;
    const root = cgroupRoot(p);
    if (out.length >= MAX_WINDOW_PROCESSES || (perCgroup.get(root) ?? 0) >= MAX_WINDOW_PROCESSES_PER_CGROUP) {
      capped = true;
      continue;
    }
    perCgroup.set(root, (perCgroup.get(root) ?? 0) + 1);
    out.push({ ...p, exited: true });
  }
  return { processes: out, capped };
}

const socketKey = (s: InspectionSocket): string => `${s.protocol}|${s.localAddress}|${s.localPort}|${s.remoteAddress}|${s.remotePort}|${s.inode}`;

function mergeSockets(window: readonly InspectionSocket[], sample: readonly InspectionSocket[]): { sockets: InspectionSocket[]; capped: boolean } {
  const old = new Map(window.map((s) => [socketKey(s), s]));
  const seen = new Set<string>();
  const out: InspectionSocket[] = [];
  for (const s of sample) {
    const key = socketKey(s);
    if (seen.has(key)) continue;
    seen.add(key);
    const before = old.get(key);
    out.push(before ? { ...s, pids: [...new Set([...s.pids, ...before.pids])].sort((a, b) => a - b) } : s);
  }
  for (const s of window) {
    const key = socketKey(s);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return { sockets: out.slice(0, MAX_WINDOW_SOCKETS_PER_NETNS), capped: out.length > MAX_WINDOW_SOCKETS_PER_NETNS };
}

function mergeNetns(window: readonly InspectionNetns[], sample: readonly InspectionNetns[]): { netns: InspectionNetns[]; capped: string[] } {
  const old = new Map(window.map((n) => [n.inode, n]));
  const seen = new Set<string>();
  const out: InspectionNetns[] = [];
  const capped: string[] = [];
  const add = (n: InspectionNetns, before: InspectionNetns | undefined): void => {
    seen.add(n.inode);
    const merged = mergeSockets(before?.sockets ?? [], n.sockets);
    if (merged.capped) capped.push(`window: netns ${n.inode} sockets capped at ${MAX_WINDOW_SOCKETS_PER_NETNS}`);
    out.push({ ...n, sockets: merged.sockets });
  };
  for (const n of sample) if (!seen.has(n.inode)) add(n, old.get(n.inode));
  for (const n of window) if (!seen.has(n.inode)) add(n, undefined);
  return { netns: out, capped };
}

/** Folds `sample` (newer than everything in `window`, same boot) into `window`; `window` null starts a window of one sample. */
export function mergeSnapshots(window: InspectionSnapshot | null, sample: InspectionSnapshot): InspectionSnapshot {
  if (window === null) {
    return { ...sample, processes: sample.processes.map((p) => mergeProcess(p, undefined)), window: { from: sample.takenAt, samples: 1 } };
  }
  const { netns, capped } = mergeNetns(window.netns, sample.netns);
  const merged = mergeProcesses(window.processes, sample.processes);
  if (merged.capped) capped.push(`window: exited processes capped at ${MAX_WINDOW_PROCESSES} / ${MAX_WINDOW_PROCESSES_PER_CGROUP} per container`);
  const errors: InspectionSnapshot['errors'] = [];
  const errorKeys = new Set<string>();
  for (const e of [...sample.errors, ...window.errors]) {
    const key = `${e.scope}\u0000${e.message}`;
    if (errorKeys.has(key) || errors.length >= MAX_WINDOW_ERRORS) continue;
    errorKeys.add(key);
    errors.push(e);
  }
  return {
    version: sample.version,
    takenAt: sample.takenAt,
    host: sample.host,
    processes: merged.processes,
    netns,
    truncated: [...new Set([...sample.truncated, ...window.truncated, ...capped])],
    errors,
    window: { from: window.window?.from ?? window.takenAt, samples: (window.window?.samples ?? 1) + 1 },
  };
}

/** Folds a newer window into an older one that was never evaluated (nothing a sample saw may be dropped): exited processes stay exited. */
export function mergeWindows(older: InspectionSnapshot, newer: InspectionSnapshot): InspectionSnapshot {
  const merged = mergeSnapshots(older, newer);
  const exited = new Set(newer.processes.filter((p) => p.exited).map(processKey));
  return {
    ...merged,
    processes: merged.processes.map((p) => (exited.has(processKey(p)) ? { ...p, exited: true } : p)),
    window: { from: older.window?.from ?? older.takenAt, samples: (older.window?.samples ?? 1) + (newer.window?.samples ?? 1) },
  };
}
