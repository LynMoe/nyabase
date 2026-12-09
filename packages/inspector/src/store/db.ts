import { Kysely, PostgresDialect, type ColumnType, type Generated } from 'kysely';
import pg from 'pg';
import type { TriageClaim, TriageFlag, TriageStatus } from '../pipeline/triage-types.js';

/*
 * Kysely types of the inspector database (migrations/). jsonb columns are
 * written as JSON text (`json()`), because the driver would turn a JS array into a PG array.
 * bigint columns come back as numbers (everything stored here is far below 2^53).
 */

type Ts = ColumnType<Date, Date | string, Date | string>;
type TsNull = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
type Json<T = unknown> = ColumnType<T, string, string>;
type JsonNull<T = unknown> = ColumnType<T | null, string | null | undefined, string | null>;

export interface SensorsTable {
  id: string;
  server_id: string;
  hostname: string;
  sensor_version: string;
  credential_sha256: string;
  enrolled_at: Generated<Date>;
  last_report_at: TsNull;
  last_snapshot_at: TsNull;
  dropped: Generated<number>;
  revoked_at: TsNull;
}

export interface SensorEnrollmentsTable {
  id: string;
  server_id: string;
  token_sha256: string;
  expires_at: Ts;
  used_at: TsNull;
  created_at: Generated<Date>;
  created_by: string;
}

export interface ReportReceiptsTable {
  sensor_id: string;
  run_id: string;
  seq: number;
  received_at: Generated<Date>;
}

/** One undecided group's triage as stored in the host's evaluation (compact copy of `UndecidedGroup.triage`). */
export interface HostTriageEntry {
  key: string;
  sha256: string | null;
  interpreter: boolean;
  noHash: boolean;
  status: TriageStatus;
  claim: TriageClaim | null;
  profile: string;
  clues: string[];
  flags: TriageFlag[];
  flaggedWorkloads: string[];
}

export interface HostEvaluation {
  counts: { workloads: number; processes: number; findings: { definite: number; strong: number; weak: number } };
  undecidedKeys: string[];
  /** Absent in evaluations written before iteration 3 (until the host's next snapshot). */
  triage?: HostTriageEntry[];
}

export interface HostSnapshotsTable {
  sensor_id: string;
  server_id: string;
  taken_at: Ts;
  received_at: Generated<Date>;
  snapshot: Json;
  evaluation: JsonNull<HostEvaluation>;
  evaluated_at: TsNull;
  /** The evaluation window being collected (migration 000005): the merge of the reports since the last evaluation; null = none. */
  pending_window: JsonNull<unknown>;
  pending_since: TsNull;
  pending_samples: Generated<number>;
  /** The evaluated window in `snapshot` started here and merges this many reports (`taken_at` is its end). */
  window_from: TsNull;
  window_samples: Generated<number>;
}

export type FactsState = 'pending' | 'fetching' | 'analyzed' | 'unavailable';

export interface BinariesTable {
  sha256: string;
  first_seen_at: Ts;
  last_seen_at: Ts;
  exe_paths: Generated<string[]>;
  process_count: Generated<number>;
  workload_count: Generated<number>;
  size_bytes: ColumnType<number | null, number | null | undefined, number | null>;
  facts: JsonNull<Record<string, unknown>>;
  facts_state: Generated<FactsState>;
  facts_state_at: Generated<Date>;
  facts_error: ColumnType<string | null, string | null | undefined, string | null>;
  fetch_attempts: Generated<number>;
  extractor_version: ColumnType<string | null, string | null | undefined, string | null>;
  artifact_size: ColumnType<number | null, number | null | undefined, number | null>;
  /** Bytes the stored artifact takes on disk (compressed); null = not stored, or stored before compression (migration 000005). */
  artifact_stored_bytes: ColumnType<number | null, number | null | undefined, number | null>;
  artifact_last_used_at: TsNull;
  analysis_batch_failures: Generated<number>;
  analysis_solo_failures: Generated<number>;
  /** The analyzer gave up on this executable: it is not fetched again. */
  analysis_failed: Generated<boolean>;
  /** Analyzer version of the last attempt (successful or not); a failed attempt is not repeated until the analyzer changes. */
  analysis_version_tried: ColumnType<string | null, string | null | undefined, string | null>;
  /** An admin asked for this binary to be analyzed again (migration 000003). */
  reanalyze_requested: Generated<boolean>;
  refetch_requested_at: TsNull;
  analysis_counters_version: ColumnType<string | null, string | null | undefined, string | null>;
  undecided_seen_at: TsNull;
  /** Start of the current flag episode (migration 000004): a plain binary group flagged in a live evaluation; NULL = not flagged. */
  flagged_since: TsNull;
}

export interface BinaryHostsTable {
  sha256: string;
  server_id: string;
  process_count: number;
  workload_count: number;
  exe_paths: string[];
}

export interface VerdictsTable {
  id: Generated<number>;
  sha256: string;
  category: string;
  family: string | null;
  by: 'human' | 'image' | 'model';
  producer: string;
  explains_process: boolean;
  note: string;
  /** Model confidence 0..1 (model suggestions only, migration 000004). */
  confidence: ColumnType<number | null, number | null | undefined, number | null>;
  at: Ts;
  created_at: Generated<Date>;
  revoked_at: TsNull;
  revoked_by: ColumnType<string | null, string | null | undefined, string | null>;
}

export interface FindingsTable {
  id: Generated<string>;
  server_id: string;
  workload_id: string;
  subject_kind: string;
  subject_key: string;
  subject_label: string;
  category: string;
  family: string | null;
  grade: 'definite' | 'strong' | 'weak';
  allowed: boolean;
  grey: boolean;
  first_seen_at: Ts;
  last_seen_at: Ts;
  active: Generated<boolean>;
  eval_id: string;
  kb_version: string;
  evidence: Json;
}

export interface ArtifactRequestsTable {
  id: string;
  sensor_id: string;
  items: Json;
  state: 'pending' | 'done' | 'expired';
  created_at: Generated<Date>;
  completed_at: TsNull;
  errors: JsonNull;
}

export interface InvestigationsTable {
  id: Generated<number>;
  sha256: string;
  model: ColumnType<string | null, string | null | undefined, string | null>;
  state: 'queued' | 'running' | 'done' | 'failed';
  requested_by: string;
  /** Why it was queued (migration 000004). */
  reason: Generated<'undecided' | 'flagged'>;
  verdict: JsonNull;
  trace: JsonNull;
  created_at: Generated<Date>;
  finished_at: TsNull;
}

export interface InventoryTable {
  singleton: Generated<boolean>;
  inventory: Json;
  revision: number;
  received_at: Ts;
}

export interface AdminLogTable {
  id: Generated<number>;
  at: Generated<Date>;
  actor_id: string;
  actor_username: string;
  impersonator_id: string | null;
  action: string;
  target: string;
  detail: JsonNull;
}

export interface Database {
  sensors: SensorsTable;
  sensor_enrollments: SensorEnrollmentsTable;
  report_receipts: ReportReceiptsTable;
  host_snapshots: HostSnapshotsTable;
  binaries: BinariesTable;
  binary_hosts: BinaryHostsTable;
  verdicts: VerdictsTable;
  findings: FindingsTable;
  artifact_requests: ArtifactRequestsTable;
  investigations: InvestigationsTable;
  inventory: InventoryTable;
  admin_log: AdminLogTable;
}

export type Db = Kysely<Database>;

/** Removes U+0000 from every string and key: PostgreSQL's jsonb and text reject it, and Go build info decoded with replacement keeps it. */
export function stripNul<T>(value: T): T {
  if (typeof value === 'string') return (value.includes('\u0000') ? value.replaceAll('\u0000', '') : value) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => stripNul(v)) as T;
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) out[stripNul(key)] = stripNul(v);
    return out as T;
  }
  return value;
}

export function json(value: unknown): string {
  const text = JSON.stringify(value);
  // JSON.stringify escapes a NUL as the six characters \u0000 (a backslash-escaped backslash before "u0000" is also caught: the slow path is exact).
  return text.includes('\\u0000') ? JSON.stringify(stripNul(value)) : text;
}

const INT8 = 20;

/** An idle client that PostgreSQL drops (restart, pg_terminate_backend) emits 'error' on the pool; unhandled it would crash the process. */
export function createPool(connectionString: string, onError: (error: Error) => void = (error) => process.stderr.write(`${new Date().toISOString()} database pool: ${error.message}\n`)): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    types: {
      getTypeParser: ((oid: number, format?: 'text' | 'binary') => (oid === INT8 ? Number : pg.types.getTypeParser(oid, format as 'text'))) as typeof pg.types.getTypeParser,
    },
  });
  pool.on('error', onError);
  return pool;
}

export function createDb(pool: pg.Pool): Db {
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}
