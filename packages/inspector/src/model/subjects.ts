/*
 * Subjects: what the inspector judges. Binaries, scripts and endpoints are
 * content-addressed and their verdicts are shared by every workload; a
 * process or a netns only exists inside one workload and is never stored in
 * the knowledge base, only as the target of a finding.
 */

export const SubjectKind = {
  /** An executable or shared object; key = sha256. */
  Binary: 'binary',
  /** A script run by an interpreter (reserved: the sensor sends no script content, interpreter groups key on the script path). */
  Script: 'script',
  /** A remote endpoint; key = normalized domain, SNI or IP. */
  Endpoint: 'endpoint',
  /** One process in one workload; key = `${workload}/${pid}@${startTicks}`. */
  Process: 'process',
  /** One network namespace of one workload; key = `${workload}/netns:${inode}`. */
  Netns: 'netns',
} as const;
export type SubjectKind = typeof SubjectKind[keyof typeof SubjectKind];

/** Subjects whose verdicts live in the knowledge base and are reused across workloads. */
export const CONTENT_ADDRESSED_KINDS: readonly SubjectKind[] = [SubjectKind.Binary, SubjectKind.Script, SubjectKind.Endpoint];

export interface SubjectRef {
  kind: SubjectKind;
  key: string;
}

export function processKey(workload: string, pid: number, startTicks: string): string {
  return `${workload}/${pid}@${startTicks}`;
}

export function netnsKey(workload: string, inode: string): string {
  return `${workload}/netns:${inode}`;
}

export function subjectId(subject: SubjectRef): string {
  return `${subject.kind}:${subject.key}`;
}

/**
 * A workload as the attribution provider resolves it from a cgroup. For
 * nyabase it is a container; `owner` comes from the inventory feed when one
 * is available and is null in offline analysis.
 */
export interface Workload {
  /** Provider-scoped id, e.g. "nyabase:<container uuid>". */
  id: string;
  provider: string;
  /** The cgroup prefix every process of the workload sits under. */
  cgroupRoot: string;
  name: string | null;
  owner: string | null;
}

/** Maps a process cgroup to a workload; null = not a workload (host process). */
export interface AttributionProvider {
  readonly id: string;
  resolve(cgroup: string): Workload | null;
}
