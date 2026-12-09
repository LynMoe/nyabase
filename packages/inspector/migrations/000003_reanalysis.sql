-- Re-analysis when the analyzer changes (its version is a hash of its code and YARA rules, see tools/analyzer).
-- `analysis_version_tried` is the analyzer version of the last attempt on this binary, successful or not, so a
-- failed re-analysis is not retried until the analyzer changes again. `reanalyze_requested` is the admin's explicit
-- "analyze this again" (cleared when the attempt ends, and also what makes the sensor fetch an evicted executable).
ALTER TABLE binaries
  ADD COLUMN analysis_version_tried text,
  ADD COLUMN reanalyze_requested boolean NOT NULL DEFAULT false,
  -- When a sensor was last asked for this executable because of a re-analysis request (one open request per sha, same retry cutoff as other fetches).
  ADD COLUMN refetch_requested_at timestamptz,
  -- The analyzer version under which analysis_batch_failures / analysis_solo_failures were counted: they are reset only when the version changes.
  ADD COLUMN analysis_counters_version text,
  -- Last time an evaluation saw this binary as an undecided, investigable group (written at most hourly): "needed triage at some point".
  ADD COLUMN undecided_seen_at timestamptz;

-- Everything analyzed so far was attempted with the version that produced its facts.
UPDATE binaries SET analysis_version_tried = extractor_version;

CREATE INDEX binaries_reanalyze_idx ON binaries (sha256) WHERE reanalyze_requested;
CREATE INDEX investigations_sha256_idx ON investigations (sha256);
CREATE INDEX investigations_finished_idx ON investigations (finished_at) WHERE finished_at IS NOT NULL;
