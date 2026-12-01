CREATE TABLE wallet_owners (
  wallet_id UUID NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (wallet_id, user_id),
  FOREIGN KEY (wallet_id, tenant_id) REFERENCES wallets(wallet_id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, tenant_id) REFERENCES auth_user_tenants(user_id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX wallet_owners_user_tenant_idx ON wallet_owners (user_id, tenant_id, wallet_id);
