# Tenant plans and quotas

| Plan       | Orders per UTC month |    Maximum order amount | Requests per UTC minute |
| ---------- | -------------------: | ----------------------: | ----------------------: |
| STARTER    |                  100 |   1,000,000 minor units |                      60 |
| GROWTH     |                1,000 |  10,000,000 minor units |                     300 |
| ENTERPRISE |               10,000 | 100,000,000 minor units |                   1,200 |

The amount cap applies to the payment amount in the order's stated currency. It uses that currency's minor units and does not perform foreign-exchange conversion. Monthly usage counts accepted orders, including orders that later fail, are canceled, or are rejected in approval. An idempotent replay uses one request from the rate limit and no additional monthly order quota.

Authenticated orders, ledger, inventory, and tenant user management share a tenant rate bucket. A tenant selects its scope with `X-Tenant-Id` when required by authentication. Rate exhaustion returns `429` with `Retry-After` in seconds. Amount or monthly order quota violations return `422` with `ORDER_AMOUNT_EXCEEDED` or `MONTHLY_ORDER_QUOTA_EXCEEDED`.

Super administrators can use `POST /admin/tenants` with `{"id":"acme","plan":"STARTER"}` and `PATCH /admin/tenants/acme/plan` with `{"plan":"GROWTH"}`. The create endpoint defaults to STARTER. Platform admin operations share a separate 60-request-per-minute bucket. Changing a plan applies its limits to existing usage in the current windows. Existing tenant IDs start on STARTER, and the existing user provisioning flow can still register a new STARTER tenant through a membership.

Apply the database migrations before deploying the API. Configure `REDIS_URL`, or `REDIS_HOST` and optionally `REDIS_PORT`, to enable short-lived cache entries for exhausted limits. PostgreSQL remains authoritative and continues enforcement during Redis outages.

The adapter integration tests use `INVENTORY_TEST_DATABASE_URL` and an isolated PostgreSQL schema. Set `QUOTA_TEST_REDIS_URL` to also verify Redis exhaustion and plan-change behavior against a real Redis server.
