-- Analysis failures are tracked apart from fetch failures: an executable the analyzer cannot process
-- is not fetched again (it would re-upload up to 512 MiB), and a batch that keeps failing is narrowed
-- down to the binary that breaks it instead of being retried forever.
ALTER TABLE binaries
  ADD COLUMN analysis_batch_failures integer NOT NULL DEFAULT 0 CHECK (analysis_batch_failures >= 0),
  ADD COLUMN analysis_solo_failures integer NOT NULL DEFAULT 0 CHECK (analysis_solo_failures >= 0),
  ADD COLUMN analysis_failed boolean NOT NULL DEFAULT false;

-- A revoked sensor's snapshot must not outlive it (re-enrolling used to leave the old row behind).
DELETE FROM host_snapshots h USING sensors s WHERE s.id = h.sensor_id AND s.revoked_at IS NOT NULL;

CREATE INDEX sensor_enrollments_created_idx ON sensor_enrollments (created_at);
