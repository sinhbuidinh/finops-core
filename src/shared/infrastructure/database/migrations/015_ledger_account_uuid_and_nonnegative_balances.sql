-- Preserve existing account identities deterministically while moving every ledger
-- reference to UUID. UUID-shaped IDs remain stable; other legacy IDs map via MD5.
ALTER TABLE journal_entry_lines DROP CONSTRAINT IF EXISTS journal_entry_lines_account_id_fkey;
ALTER TABLE ledger_account_balances DROP CONSTRAINT IF EXISTS ledger_account_balances_account_id_fkey;
ALTER TABLE wallets DROP CONSTRAINT IF EXISTS wallets_ledger_account_id_fkey;
ALTER TABLE ledger_accounts DROP CONSTRAINT IF EXISTS ledger_accounts_pkey;

-- Build the legacy mapping once and reuse a migration-scoped constant. The DO
-- block and temporary table disappear with this migration; no helper function
-- or permanent schema object is left behind.
DO $$
DECLARE
  platform_clearing_id CONSTANT UUID := '00000000-0000-4000-8000-000000000001';
BEGIN
  CREATE TEMP TABLE ledger_account_id_map ON COMMIT DROP AS
  SELECT account_id AS old_id,
    CASE
      WHEN account_id = 'platform:order-clearing' THEN platform_clearing_id
      WHEN account_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN account_id::uuid
      ELSE (substr(md5(account_id),1,8)||'-'||substr(md5(account_id),9,4)||'-4'||substr(md5(account_id),14,3)||'-8'||substr(md5(account_id),18,3)||'-'||substr(md5(account_id),21,12))::uuid
    END AS new_id
  FROM ledger_accounts;

  UPDATE ledger_accounts account
    SET account_id = mapping.new_id::text
  FROM ledger_account_id_map mapping
  WHERE account.account_id = mapping.old_id;
  UPDATE journal_entry_lines line
    SET account_id = mapping.new_id::text
  FROM ledger_account_id_map mapping
  WHERE line.account_id = mapping.old_id;
  UPDATE ledger_account_balances balance
    SET account_id = mapping.new_id::text
  FROM ledger_account_id_map mapping
  WHERE balance.account_id = mapping.old_id;
  UPDATE wallets wallet
    SET ledger_account_id = mapping.new_id::text
  FROM ledger_account_id_map mapping
  WHERE wallet.ledger_account_id = mapping.old_id;

  INSERT INTO ledger_accounts (account_id, name, type, tenant_id)
  VALUES (platform_clearing_id::text, 'Platform order clearing', 'ASSET', NULL)
  ON CONFLICT (account_id) DO NOTHING;
END $$;

DROP TABLE IF EXISTS ledger_account_id_map;

ALTER TABLE ledger_accounts ALTER COLUMN account_id TYPE UUID USING account_id::uuid;
ALTER TABLE journal_entry_lines ALTER COLUMN account_id TYPE UUID USING account_id::uuid;
ALTER TABLE ledger_account_balances ALTER COLUMN account_id TYPE UUID USING account_id::uuid;
ALTER TABLE wallets ALTER COLUMN ledger_account_id TYPE UUID USING ledger_account_id::uuid;
ALTER TABLE ledger_accounts ADD PRIMARY KEY (account_id);
ALTER TABLE journal_entry_lines ADD CONSTRAINT journal_entry_lines_account_id_fkey FOREIGN KEY (account_id) REFERENCES ledger_accounts(account_id) ON DELETE RESTRICT;
ALTER TABLE ledger_account_balances ADD CONSTRAINT ledger_account_balances_account_id_fkey FOREIGN KEY (account_id) REFERENCES ledger_accounts(account_id) ON DELETE RESTRICT;
ALTER TABLE wallets ADD CONSTRAINT wallets_ledger_account_id_fkey FOREIGN KEY (ledger_account_id) REFERENCES ledger_accounts(account_id) ON DELETE RESTRICT;

ALTER TABLE ledger_account_balances ADD CONSTRAINT ledger_account_balances_nonnegative CHECK (balance_minor_units >= 0);
