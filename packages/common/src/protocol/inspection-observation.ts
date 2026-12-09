import { z } from 'zod';

/*
 * Inspection observations: what `nyabase-sensor` reports about one host.
 *
 * The sensor runs on the host, reads /proc (and, at later detection levels,
 * eBPF and packet captures) and never writes anything or enters a workload's
 * mount namespace. It knows nothing about users, categories or policy: it
 * reports the cgroup of each process, and the inspector's attribution
 * provider maps cgroups to workloads and owners.
 *
 * The Rust sensor (tools/sensor) emits exactly these shapes as JSON
 * (camelCase); a contract test validates its fixtures against this schema.
 */

export const INSPECTION_OBSERVATION_VERSION = 1;

/** Command lines are redacted at the source; this marks each replaced argument. */
export const INSPECTION_REDACTED = '«redacted»';

/** A sha256 in lowercase hex. */
export const zSha256 = z.string().regex(/^[0-9a-f]{64}$/);

/** Kernel identities (inodes, start times, device numbers) can exceed 2^53: carried as decimal strings. */
const zKernelId = z.string().regex(/^[0-9]+$/);

export const zInspectionHost = z.object({
  hostname: z.string(),
  /** /proc/sys/kernel/random/boot_id: process start times are only comparable within one boot. */
  bootId: z.string(),
  kernel: z.string(),
  sensorVersion: z.string(),
  /** Clock ticks per second (start times and CPU ticks are in these). */
  clockTicks: z.number().int().positive(),
});
export type InspectionHost = z.infer<typeof zInspectionHost>;

/**
 * The executable of a process, read through /proc/<pid>/exe (never by path inside
 * the workload's root). `sha256` is null when the file is over the hashing cap,
 * vanished, or could not be read; `error` then says why.
 */
export const zInspectionExe = z.object({
  /** readlink(/proc/<pid>/exe) as the process sees it; may end in " (deleted)". */
  path: z.string(),
  dev: zKernelId,
  ino: zKernelId,
  size: z.number().int().nonnegative(),
  mtimeSec: z.number().int(),
  deleted: z.boolean(),
  /** Executed from a memfd (fileless): the path starts with "/memfd:". */
  memfd: z.boolean(),
  sha256: zSha256.nullable(),
  error: z.string().nullable(),
});
export type InspectionExe = z.infer<typeof zInspectionExe>;

export const zInspectionProcess = z.object({
  pid: z.number().int().positive(),
  ppid: z.number().int().nonnegative(),
  /** Field 22 of /proc/<pid>/stat: with `pid` and the boot id, identifies the process. */
  startTicks: zKernelId,
  /** Host-side uid (an isolated idmap shifts guest root to a high host uid). */
  uid: z.number().int().nonnegative(),
  comm: z.string(),
  /** Redacted argv; arguments that look like secrets become INSPECTION_REDACTED. */
  argv: z.array(z.string()),
  /** True when argv was cut to the sensor's size cap. */
  argvTruncated: z.boolean(),
  exe: zInspectionExe.nullable(),
  /** The process's cgroup v2 path, e.g. "/lxc.payload.nyc-<32 hex>/system.slice/ssh.service". */
  cgroup: z.string(),
  /** Inode of /proc/<pid>/ns/net. */
  netns: zKernelId,
  /** Inode of /proc/<pid>/ns/mnt. */
  mntns: zKernelId,
  state: z.string(),
  threads: z.number().int().nonnegative(),
  utimeTicks: z.number().int().nonnegative(),
  stimeTicks: z.number().int().nonnegative(),
  rssBytes: z.number().int().nonnegative(),
  /** Paths of shared objects mapped executable (from /proc/<pid>/maps), deduplicated, capped. */
  libraries: z.array(z.string()),
  /** Only in an evaluation window (never sent by the sensor): the process was in an earlier sample of the window but not in the newest one. */
  exited: z.boolean().optional(),
});
export type InspectionProcess = z.infer<typeof zInspectionProcess>;

export const InspectionSocketProtocol = {
  Tcp: 'tcp',
  Tcp6: 'tcp6',
  Udp: 'udp',
  Udp6: 'udp6',
} as const;
export type InspectionSocketProtocol = typeof InspectionSocketProtocol[keyof typeof InspectionSocketProtocol];

export const zInspectionSocket = z.object({
  protocol: z.enum(['tcp', 'tcp6', 'udp', 'udp6']),
  localAddress: z.string(),
  localPort: z.number().int().min(0).max(65535),
  remoteAddress: z.string(),
  remotePort: z.number().int().min(0).max(65535),
  /** TCP state name (LISTEN, ESTABLISHED, …); UDP sockets report UNCONN or ESTABLISHED. */
  state: z.string(),
  inode: zKernelId,
  /** Processes holding the socket (from /proc/<pid>/fd), possibly empty. */
  pids: z.array(z.number().int().positive()),
});
export type InspectionSocket = z.infer<typeof zInspectionSocket>;

export const zInspectionInterface = z.object({
  name: z.string(),
  rxBytes: z.number().int().nonnegative(),
  txBytes: z.number().int().nonnegative(),
  rxPackets: z.number().int().nonnegative(),
  txPackets: z.number().int().nonnegative(),
});
export type InspectionInterface = z.infer<typeof zInspectionInterface>;

/** One network namespace, read once through any of its processes. */
export const zInspectionNetns = z.object({
  inode: zKernelId,
  interfaces: z.array(zInspectionInterface),
  sockets: z.array(zInspectionSocket),
});
export type InspectionNetns = z.infer<typeof zInspectionNetns>;

export const zInspectionError = z.object({
  /** What failed, e.g. "pid 1234 exe" or "netns 4026532 tcp6". */
  scope: z.string(),
  message: z.string(),
});

/**
 * A full snapshot of one host. Only processes in workload cgroups are listed
 * (the sensor's cgroup filter); host processes are out of scope.
 */
export const zInspectionSnapshot = z.object({
  version: z.literal(INSPECTION_OBSERVATION_VERSION),
  /** RFC 3339. */
  takenAt: z.string(),
  host: zInspectionHost,
  processes: z.array(zInspectionProcess),
  netns: z.array(zInspectionNetns),
  /** Set when a cap cut the listing (processes, sockets per netns, …). */
  truncated: z.array(z.string()),
  errors: z.array(zInspectionError),
  /** Only in an evaluation window (never sent by the sensor): the merge of `samples` reports, the first taken at `from` (RFC 3339), the newest at `takenAt`. */
  window: z.object({ from: z.string(), samples: z.number().int().positive() }).optional(),
});
export type InspectionSnapshot = z.infer<typeof zInspectionSnapshot>;

/** One executable the inspector asks the sensor to send: re-read through /proc/<pid>/exe, sent only if the hash still matches. */
export const zInspectionArtifactRequest = z.object({
  pid: z.number().int().positive(),
  startTicks: zKernelId,
  sha256: zSha256,
});
export type InspectionArtifactRequest = z.infer<typeof zInspectionArtifactRequest>;
