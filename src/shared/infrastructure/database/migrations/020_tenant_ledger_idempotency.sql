ALTER TABLE ledger_account_balances
  DROP CONSTRAINT IF EXISTS ledger_account_balances_nonnegative;

-- Completed ledger writes retain their request fingerprint and response.
UPDATE idempotency_keys AS idem
   SET scope = idem.scope || ':tenant:' || entry.tenant_id
  FROM journal_entries AS entry
 WHERE idem.scope IN ('ledger:post', 'ledger:reverse')
   AND idem.state = 'COMPLETED'
   AND idem.response_body->>'id' = entry.entry_id
   AND entry.tenant_id IS NOT NULL;
