-- Replace caller supplied wallet identifiers with database generated UUIDs.
-- Keep valid UUIDs; assign new UUIDs to legacy arbitrary text identifiers.
ALTER TABLE wallets
  ALTER COLUMN wallet_id DROP DEFAULT,
  ALTER COLUMN wallet_id TYPE UUID
    USING CASE
      WHEN wallet_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN wallet_id::uuid
      ELSE gen_random_uuid()
    END,
  ALTER COLUMN wallet_id SET DEFAULT gen_random_uuid();
