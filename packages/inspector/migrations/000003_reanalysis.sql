-- Re-analysis when the analyzer changes (its version is a hash of its code and YARA rules, see tools/analyzer).
-- `analysis_version_tried` is the analyzer version of the last attempt on this binary, successful or not, so a
-- failed re-analysis is not retried until the analyzer changes again. `reanalyze_requested` is the admin's explicit
-- "analyze this again" (cleared when the attempt ends, and also what makes the sensor fetch an evicted executable).
ALTER TABLE binaries
  ADD COLUMN analysis_version_tried text,
  ADD COLUMN reanalyze_requested boolean NOT NULL DEFAULT false;

-- Everything analyzed so far was attempted with the version that produced its facts.
UPDATE binaries SET analysis_version_tried = extractor_version;

CREATE INDEX binaries_reanalyze_idx ON binaries (sha256) WHERE reanalyze_requested;
CREATE INDEX investigations_sha256_idx ON investigations (sha256);
CREATE INDEX investigations_finished_idx ON investigations (finished_at) WHERE finished_at IS NOT NULL;
