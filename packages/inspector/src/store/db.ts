import { Kysely, PostgresDialect, type ColumnType, type Generated } from 'kysely';
import pg from 'pg';

/*
 * Kysely types of the inspector database (migrations/000001_initial.sql). jsonb columns are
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

export interface HostEvaluation {
  counts: { workloads: number; processes: number; findings: { definite: number; strong: number; weak: number } };
  undecidedKeys: string[];
}

export interface HostSnapshotsTable {
  sensor_id: string;
  server_id: string;
  taken_at: Ts;
  received_at: Generated<Date>;
  snapshot: Json;
  evaluation: JsonNull<HostEvaluation>;
  evaluated_at: TsNull;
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
  artifact_last_used_at: TsNull;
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

export function json(value: unknown): string {
  return JSON.stringify(value);
}

const INT8 = 20;

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({
    connectionString,
    max: 10,
    types: {
      getTypeParser: ((oid: number, format?: 'text' | 'binary') => (oid === INT8 ? Number : pg.types.getTypeParser(oid, format as 'text'))) as typeof pg.types.getTypeParser,
    },
  });
}

export function createDb(pool: pg.Pool): Db {
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}
