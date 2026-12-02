CREATE TABLE tenants (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  plan TEXT NOT NULL DEFAULT 'STARTER' CHECK (plan IN ('STARTER', 'GROWTH', 'ENTERPRISE')),
  quota_revision UUID NOT NULL DEFAULT gen_random_uuid()
);

INSERT INTO tenants (id)
SELECT tenant_id FROM auth_user_tenants
UNION SELECT tenant_id FROM fulfillment_orders
UNION SELECT tenant_id FROM inventory_items
UNION SELECT tenant_id FROM wallets
UNION SELECT tenant_id FROM ledger_accounts WHERE tenant_id IS NOT NULL
UNION SELECT tenant_id FROM journal_entries WHERE tenant_id IS NOT NULL;

-- Existing user provisioning can still introduce a tenant on its default plan.
CREATE FUNCTION provision_membership_tenant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO tenants (id) VALUES (NEW.tenant_id) ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER provision_membership_tenant
  BEFORE INSERT OR UPDATE OF tenant_id ON auth_user_tenants
  FOR EACH ROW EXECUTE FUNCTION provision_membership_tenant();

ALTER TABLE auth_user_tenants ADD FOREIGN KEY (tenant_id) REFERENCES tenants (id);

CREATE TABLE tenant_monthly_order_usage (
  tenant_id TEXT NOT NULL REFERENCES tenants (id),
  period DATE NOT NULL,
  used INTEGER NOT NULL CHECK (used > 0),
  PRIMARY KEY (tenant_id, period)
);

INSERT INTO tenant_monthly_order_usage (tenant_id, period, used)
SELECT tenant_id, date_trunc('month', created_at AT TIME ZONE 'UTC')::date, count(*)::integer
FROM fulfillment_orders
GROUP BY 1, 2;

CREATE TABLE quota_rate_windows (
  bucket TEXT PRIMARY KEY,
  minute BIGINT NOT NULL,
  used INTEGER NOT NULL CHECK (used > 0)
);

-- Preserve completed order replays while scoping their keys by tenant.
UPDATE idempotency_keys AS idem
SET scope = idem.scope || ':tenant:' || orders.tenant_id
FROM fulfillment_orders AS orders
WHERE idem.state = 'COMPLETED'
  AND idem.response_body->>'id' = orders.id::text
  AND idem.scope IN ('orders:create', 'orders:' || orders.id || ':cancel');
