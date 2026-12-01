ALTER TABLE journal_entries
  ADD COLUMN reference JSONB;

ALTER TABLE journal_entries
  ADD CONSTRAINT journal_entries_reference_shape CHECK (
    reference IS NULL OR (
      jsonb_typeof(reference) = 'object'
      AND jsonb_typeof(reference->'type') = 'string'
      AND length(trim(reference->>'type')) > 0
      AND jsonb_typeof(reference->'id') = 'string'
      AND length(trim(reference->>'id')) > 0
    )
  );
