-- Automatic triage from clues (iteration 3). Triage itself is recomputed on every evaluation and stored only inside the
-- host's evaluation document; what is persisted here is what it needs to compare against.

-- A model suggestion's confidence (0..1), the number a triage claim is judged by. Only model suggestions carry one.
ALTER TABLE verdicts ADD COLUMN confidence real CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1));

-- Suggestions written so far kept the number in their note: "... (confidence 0.9)", followed by an optional "[family claimed: x]".
UPDATE verdicts SET confidence = (regexp_match(note, '\(confidence ([01](?:\.[0-9]+)?)\)(?: \[family claimed:[^\]]*\])?$'))[1]::real
WHERE by = 'model' AND note ~ '\(confidence [01](\.[0-9]+)?\)( \[family claimed:[^\]]*\])?$'
  AND (regexp_match(note, '\(confidence ([01](?:\.[0-9]+)?)\)(?: \[family claimed:[^\]]*\])?$'))[1]::numeric <= 1;

-- Why an investigation was queued: nothing said what the binary is (`undecided`), or it behaves in a way that needs a person (`flagged`, once per flag episode).
ALTER TABLE investigations ADD COLUMN reason text NOT NULL DEFAULT 'undecided' CHECK (reason IN ('undecided', 'flagged'));

-- Since when a plain binary group has been flagged in a live evaluation (NULL = not flagged anywhere): the start of the current flag episode.
ALTER TABLE binaries ADD COLUMN flagged_since timestamptz;
CREATE INDEX binaries_flagged_idx ON binaries (sha256) WHERE flagged_since IS NOT NULL;
