import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { defaultKbDir } from '../kb/default-dir.js';
import { DEFAULT_TRIAGE_MODEL_CONFIDENCE } from '../pipeline/triage-types.js';
import { DEFAULT_INTERNAL_NETWORKS, parseCidr } from '../pipeline/peer-directory.js';

/*
 * Service configuration: a YAML file (`inspector serve --config FILE`) with environment
 * overrides for the deployment-specific values. Secrets never live in the YAML: the Backend
 * token is `INSPECTOR_TOKEN` (env only), the model gateway key is read from an env file whose
 * path the config names.
 */

const GIB = 1024 ** 3;
const ARCHIVE_RETENTION_DAYS = 365;
const ARCHIVE_MAX_BYTES = 20 * GIB;

const zCidr = z.string().refine((text) => parseCidr(text) !== null, { message: 'not an IPv4 address or CIDR' });

export const zInspectorConfig = z.object({
  /** The sensor API: plain HTTP, TLS is terminated by a reverse proxy in front of it. */
  listen: z.object({
    address: z.string().default('127.0.0.1'),
    port: z.number().int().min(0).max(65535).default(8480),
  }).default({ address: '127.0.0.1', port: 8480 }),
  /** The URL sensors reach this service on (the reverse proxy), used in the install command. Required by `serve` (`requirePublicUrl`), optional for the commands that never print it. */
  publicUrl: z.string().default(''),
  /** The inspector's own PostgreSQL database, never nyabase's. */
  databaseUrl: z.string().min(1),
  backend: z.object({
    /** wss://<backend>/ws/inspector */
    url: z.string().min(1),
  }),
  kbDir: z.string().default(() => defaultKbDir()),
  /** Artifacts (executables the sensors uploaded) and temporary uploads. */
  dataDir: z.string().min(1),
  analyzer: z.object({
    image: z.string().default('nyabase-analyzer:latest'),
    docker: z.string().default('docker'),
    concurrency: z.literal(1).default(1),
    batchTimeoutSeconds: z.number().int().positive().default(2400),
    /** Executables larger than this are not fetched (the analyzer's own limit is 512 MiB). */
    maxArtifactBytes: z.number().int().positive().default(512 * 1024 * 1024),
  }).default({ image: 'nyabase-analyzer:latest', docker: 'docker', concurrency: 1, batchTimeoutSeconds: 2400, maxArtifactBytes: 512 * 1024 * 1024 }),
  sensor: z.object({
    /** Seconds between reports. */
    intervalSeconds: z.number().int().min(10).max(3600).default(60),
    /** Cadence while artifact requests are pending. */
    pendingIntervalSeconds: z.number().int().min(10).max(3600).default(10),
  }).default({ intervalSeconds: 60, pendingIntervalSeconds: 10 }),
  /**
   * Evaluation windows: a host is evaluated at most once per `intervalSeconds` on the merge of every report received since its previous
   * evaluation (nothing a report saw is lost). 0 = evaluate every report.
   */
  evaluation: z.object({
    intervalSeconds: z.number().int().min(0).max(3600).default(300),
  }).default({ intervalSeconds: 300 }),
  artifacts: z.object({
    /** Cap on the bytes the stored executables take on disk (compressed). */
    maxBytes: z.number().int().positive().default(20 * GIB),
  }).default({ maxBytes: 20 * GIB }),
  /** Compressed archive of every report and evaluation, and of pruned records (see README, "Archive"). */
  archive: z.object({
    enabled: z.boolean().default(true),
    /** Days kept; whole days are removed oldest first. */
    retentionDays: z.number().int().min(1).max(3650).default(ARCHIVE_RETENTION_DAYS),
    /** Cap on the archive's size on disk; the oldest days go first when it is exceeded. */
    maxBytes: z.number().int().positive().default(ARCHIVE_MAX_BYTES),
  }).default({ enabled: true, retentionDays: ARCHIVE_RETENTION_DAYS, maxBytes: ARCHIVE_MAX_BYTES }),
  model: z.object({
    enabled: z.boolean().default(false),
    /** An env file with LITELLM_BASE_URL / LITELLM_API_KEY (see src/llm/env.ts). */
    envFile: z.string().nullable().default(null),
    name: z.string().nullable().default(null),
    maxInvestigationsPerHour: z.number().int().positive().default(20),
    /** Queue investigations by itself for undecided binaries (needs `enabled`); admin requests always go first. */
    autoInvestigate: z.boolean().default(false),
  }).default({ enabled: false, envFile: null, name: null, maxInvestigationsPerHour: 20, autoInvestigate: false }),
  /** Automatic triage of undecided groups (see README, "Triage"). */
  triage: z.object({
    /** A model suggestion counts as a claim only at or above this confidence. */
    modelConfidence: z.number().min(0).max(1).default(DEFAULT_TRIAGE_MODEL_CONFIDENCE),
    /** IPv4 CIDRs of platform infrastructure (SSH / HTTP proxies): their connections to a workload are the platform's own. */
    platformPeers: z.array(zCidr).default([]),
    /** IPv4 CIDRs of networks inside a workload (nested Docker bridges, private ranges): traffic with them is not "external". */
    internalNetworks: z.array(zCidr).default([...DEFAULT_INTERNAL_NETWORKS]),
  }).default({ modelConfidence: DEFAULT_TRIAGE_MODEL_CONFIDENCE, platformPeers: [], internalNetworks: [...DEFAULT_INTERNAL_NETWORKS] }),
}).strict();
export type InspectorConfig = z.infer<typeof zInspectorConfig>;

export interface ServiceSecrets {
  /** Bearer token of the Backend control link. */
  inspectorToken: string;
}

/** Environment overrides: INSPECTOR_DATABASE_URL, INSPECTOR_BACKEND_URL, INSPECTOR_LISTEN_ADDRESS, INSPECTOR_PORT, INSPECTOR_PUBLIC_URL, INSPECTOR_DATA_DIR, INSPECTOR_KB_DIR. */
export function applyEnv(raw: Record<string, unknown>, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  const section = (name: string): Record<string, unknown> => {
    const current = out[name];
    const copy = typeof current === 'object' && current !== null ? { ...(current as Record<string, unknown>) } : {};
    out[name] = copy;
    return copy;
  };
  if (env.INSPECTOR_DATABASE_URL) out.databaseUrl = env.INSPECTOR_DATABASE_URL;
  if (env.INSPECTOR_PUBLIC_URL) out.publicUrl = env.INSPECTOR_PUBLIC_URL;
  if (env.INSPECTOR_DATA_DIR) out.dataDir = env.INSPECTOR_DATA_DIR;
  if (env.INSPECTOR_KB_DIR) out.kbDir = env.INSPECTOR_KB_DIR;
  if (env.INSPECTOR_BACKEND_URL) section('backend').url = env.INSPECTOR_BACKEND_URL;
  if (env.INSPECTOR_LISTEN_ADDRESS) section('listen').address = env.INSPECTOR_LISTEN_ADDRESS;
  if (env.INSPECTOR_PORT) section('listen').port = Number(env.INSPECTOR_PORT);
  return out;
}

export function parseConfig(text: string, env: NodeJS.ProcessEnv = process.env): InspectorConfig {
  const doc = parseYaml(text) as unknown;
  const raw = typeof doc === 'object' && doc !== null && !Array.isArray(doc) ? (doc as Record<string, unknown>) : {};
  const parsed = zInspectorConfig.safeParse(applyEnv(raw, env));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`invalid inspector configuration:\n${issues.join('\n')}`);
  }
  return parsed.data;
}

/** `serve` hands the public URL to every enrolling sensor, so a missing or malformed one is a startup error, not a placeholder. */
export function requirePublicUrl(config: InspectorConfig): string {
  const value = config.publicUrl.trim();
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    // reported below
  }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    throw new Error('publicUrl is not set (or not an http(s) URL): set publicUrl in the config file or INSPECTOR_PUBLIC_URL; sensors are told to enroll against it');
  }
  return value.replace(/\/+$/, '');
}

export function loadConfig(file: string, env: NodeJS.ProcessEnv = process.env): InspectorConfig {
  return parseConfig(readFileSync(file, 'utf8'), env);
}

export function loadSecrets(env: NodeJS.ProcessEnv = process.env): ServiceSecrets {
  const token = env.INSPECTOR_TOKEN;
  if (!token) throw new Error('INSPECTOR_TOKEN is not set (the Backend control link token)');
  return { inspectorToken: token };
}
