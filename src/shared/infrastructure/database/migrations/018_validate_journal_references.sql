ALTER TABLE journal_entries
  DROP CONSTRAINT journal_entries_reference_shape;

ALTER TABLE journal_entries
  ADD CONSTRAINT journal_entries_reference_shape CHECK (
    reference IS NULL OR CASE
      WHEN jsonb_typeof(reference) = 'object' THEN COALESCE((
        jsonb_typeof(reference->'type') = 'string'
        AND length(trim(reference->>'type')) > 0
        AND jsonb_typeof(reference->'id') = 'string'
        AND length(trim(reference->>'id')) > 0
      ), FALSE)
      ELSE FALSE
    END
  );
