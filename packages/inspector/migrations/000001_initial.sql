-- Inspector service database (its own database, never nyabase's).
-- Raw snapshots hold users' command lines: only the LATEST per sensor is kept.

CREATE TABLE sensors (
  id uuid PRIMARY KEY,
  server_id uuid NOT NULL,
  hostname text NOT NULL,
  sensor_version text NOT NULL,
  credential_sha256 char(64) NOT NULL,
  enrolled_at timestamptz NOT NULL DEFAULT now(),
  last_report_at timestamptz,
  last_snapshot_at timestamptz,
  dropped integer NOT NULL DEFAULT 0 CHECK (dropped >= 0),
  revoked_at timestamptz
);
-- At most one live sensor per server: enrolling again revokes the previous one.
CREATE UNIQUE INDEX sensors_live_server_key ON sensors (server_id) WHERE revoked_at IS NULL;

CREATE TABLE sensor_enrollments (
  id uuid PRIMARY KEY,
  server_id uuid NOT NULL,
  token_sha256 char(64) NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL
);

CREATE TABLE report_receipts (
  sensor_id uuid NOT NULL REFERENCES sensors (id) ON DELETE CASCADE,
  run_id uuid NOT NULL,
  seq bigint NOT NULL CHECK (seq > 0),
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sensor_id, run_id, seq)
);
CREATE INDEX report_receipts_received_at_idx ON report_receipts (received_at);

CREATE TABLE host_snapshots (
  sensor_id uuid PRIMARY KEY REFERENCES sensors (id) ON DELETE CASCADE,
  server_id uuid NOT NULL,
  taken_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  snapshot jsonb NOT NULL,
  -- What the last evaluation of this snapshot found (counts and the undecided binary group keys).
  evaluation jsonb,
  evaluated_at timestamptz
);
CREATE INDEX host_snapshots_server_idx ON host_snapshots (server_id);

CREATE TABLE binaries (
  sha256 char(64) PRIMARY KEY,
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  exe_paths text[] NOT NULL DEFAULT '{}',
  process_count integer NOT NULL DEFAULT 0,
  workload_count integer NOT NULL DEFAULT 0,
  size_bytes bigint,
  facts jsonb,
  facts_state text NOT NULL DEFAULT 'pending' CHECK (facts_state IN ('pending', 'fetching', 'analyzed', 'unavailable')),
  facts_state_at timestamptz NOT NULL DEFAULT now(),
  facts_error text,
  fetch_attempts integer NOT NULL DEFAULT 0,
  extractor_version text,
  artifact_size bigint,
  artifact_last_used_at timestamptz
);
CREATE INDEX binaries_state_idx ON binaries (facts_state);
CREATE INDEX binaries_last_seen_idx ON binaries (last_seen_at);

-- Which hosts run a binary (the latest snapshot of each host), so a verdict or new facts re-evaluate exactly those.
CREATE TABLE binary_hosts (
  sha256 char(64) NOT NULL REFERENCES binaries (sha256) ON DELETE CASCADE,
  server_id uuid NOT NULL,
  process_count integer NOT NULL,
  workload_count integer NOT NULL,
  exe_paths text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (sha256, server_id)
);
CREATE INDEX binary_hosts_server_idx ON binary_hosts (server_id);

CREATE TABLE verdicts (
  id bigserial PRIMARY KEY,
  sha256 char(64) NOT NULL,
  category text NOT NULL,
  family text,
  by text NOT NULL CHECK (by IN ('human', 'image', 'model')),
  producer text NOT NULL,
  explains_process boolean NOT NULL DEFAULT false,
  note text NOT NULL DEFAULT '',
  at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A human verdict is withdrawn (DELETE), never removed: the history stays.
  revoked_at timestamptz,
  revoked_by text
);
CREATE INDEX verdicts_sha256_idx ON verdicts (sha256);

CREATE TABLE findings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  server_id uuid NOT NULL,
  workload_id text NOT NULL,
  subject_kind text NOT NULL,
  subject_key text NOT NULL,
  subject_label text NOT NULL,
  category text NOT NULL,
  family text,
  grade text NOT NULL CHECK (grade IN ('definite', 'strong', 'weak')),
  allowed boolean NOT NULL,
  grey boolean NOT NULL,
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  active boolean NOT NULL DEFAULT true,
  -- Evaluation that last touched the row: rows of the host without it were absent from the snapshot.
  eval_id uuid NOT NULL,
  kb_version text NOT NULL,
  evidence jsonb NOT NULL,
  UNIQUE (workload_id, subject_kind, subject_key, category)
);
CREATE INDEX findings_active_idx ON findings (active, last_seen_at DESC, id);
CREATE INDEX findings_server_idx ON findings (server_id, active);
CREATE INDEX findings_workload_idx ON findings (workload_id);

CREATE TABLE artifact_requests (
  id uuid PRIMARY KEY,
  sensor_id uuid NOT NULL REFERENCES sensors (id) ON DELETE CASCADE,
  items jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'done', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  errors jsonb
);
-- One outstanding request per sensor.
CREATE UNIQUE INDEX artifact_requests_open_key ON artifact_requests (sensor_id) WHERE state = 'pending';

CREATE TABLE investigations (
  id bigserial PRIMARY KEY,
  sha256 char(64) NOT NULL,
  model text,
  state text NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed')),
  requested_by text NOT NULL,
  verdict jsonb,
  trace jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE UNIQUE INDEX investigations_open_key ON investigations (sha256) WHERE state IN ('queued', 'running');

CREATE TABLE inventory (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  inventory jsonb NOT NULL,
  revision bigint NOT NULL,
  received_at timestamptz NOT NULL
);

CREATE TABLE admin_log (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid NOT NULL,
  actor_username text NOT NULL,
  impersonator_id uuid,
  action text NOT NULL,
  target text NOT NULL,
  detail jsonb
);
