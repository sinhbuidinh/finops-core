ALTER TABLE ledger_accounts
  ADD COLUMN account_scope TEXT;

UPDATE ledger_accounts
   SET account_scope = CASE WHEN tenant_id IS NULL THEN 'PLATFORM' ELSE 'TENANT' END;

ALTER TABLE ledger_accounts
  ADD COLUMN system_key TEXT;

ALTER TABLE ledger_accounts
  ALTER COLUMN account_scope SET NOT NULL,
  ALTER COLUMN account_scope SET DEFAULT 'TENANT',
  ADD CONSTRAINT ledger_accounts_scope_valid CHECK (
    (account_scope = 'TENANT' AND tenant_id IS NOT NULL)
    OR (account_scope = 'PLATFORM' AND tenant_id IS NULL)
  ),
  ADD CONSTRAINT ledger_accounts_system_key_scope CHECK (
    system_key IS NULL OR account_scope = 'PLATFORM'
  );

DO $$
DECLARE
  clearing_account_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO clearing_account_count
    FROM ledger_accounts
   WHERE account_scope = 'PLATFORM' AND name = 'Platform order clearing';
  IF clearing_account_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one platform order clearing account; found %', clearing_account_count;
  END IF;
END;
$$ LANGUAGE plpgsql;

UPDATE ledger_accounts
   SET system_key = 'ORDER_CLEARING'
 WHERE account_scope = 'PLATFORM' AND name = 'Platform order clearing';

CREATE UNIQUE INDEX ledger_accounts_system_key_unique
  ON ledger_accounts (system_key)
  WHERE system_key IS NOT NULL;
