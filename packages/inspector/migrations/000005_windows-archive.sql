-- Evaluation windows (iteration 4). Sensors keep reporting every minute; a host is evaluated once per `evaluation.intervalSeconds`
-- on the merge of every report received since its previous evaluation.
--
-- `snapshot` stays what every live view and the investigation worker read: the last EVALUATED window (a merged snapshot, see
-- pipeline/window.ts). The window being collected is kept here, durable, so a restart loses nothing:
--   pending_window   the merge of the reports received since the last evaluation (NULL = none)
--   pending_since    when the first of them was received (the evaluation is due `intervalSeconds` after it)
--   pending_samples  how many reports it merges (0 exactly when pending_window is NULL)
-- and on the evaluated row: when its window started and how many reports it merged (taken_at is the window's end).
ALTER TABLE host_snapshots
  ADD COLUMN pending_window jsonb,
  ADD COLUMN pending_since timestamptz,
  ADD COLUMN pending_samples integer NOT NULL DEFAULT 0 CHECK (pending_samples >= 0),
  ADD COLUMN window_from timestamptz,
  ADD COLUMN window_samples integer NOT NULL DEFAULT 1 CHECK (window_samples > 0),
  ADD CONSTRAINT host_snapshots_pending_consistent CHECK (
    (pending_window IS NULL) = (pending_samples = 0) AND (pending_window IS NULL) = (pending_since IS NULL)
  );

-- Bytes the stored artifact takes on disk (compressed); NULL = not stored, or stored before compression (artifact_size is then the size on disk).
ALTER TABLE binaries ADD COLUMN artifact_stored_bytes bigint CHECK (artifact_stored_bytes IS NULL OR artifact_stored_bytes >= 0);
