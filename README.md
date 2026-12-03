# Commerce & FinOps Core

A NestJS modular monolith for multi-tenant order processing. Tenant quota controls admission, the approval workflow gates policy-sensitive orders, the fulfillment saga reserves inventory and settles payment, and the double-entry ledger records financial movements.

```mermaid
flowchart LR
    Client --> API[NestJS HTTP API]
    API --> Quota[Tenant and quota]
    API --> Fulfillment[Order and fulfillment]
    Fulfillment --> Approval[Approval workflow and audit]
    Fulfillment --> Ledger[Double-entry ledger]
    Fulfillment --> Inventory[Inventory adapter]
    Fulfillment --> Jobs[Durable saga jobs]
    Jobs --> Fulfillment
    Fulfillment --> Outbox[Transactional outbox]
```

## Local setup

Use Node.js 26, npm, and Docker Compose. Create a local `.env` with the following settings. Generate the two auth secrets independently, for example with `openssl rand -hex 32`.

```dotenv
DB_HOST=localhost
DB_USER=postgres
DB_PASSWORD=postgres
DB_NAME=finops_core
REDIS_HOST=localhost
AUTH_JWT_SECRET=<generated-secret>
AUTH_BOOTSTRAP_TOKEN=<generated-bootstrap-token>
APPROVAL_RULES_JSON='[{"id":"large-usd","type":"amount-threshold","parameters":{"currency":"USD","minorUnits":"10000"}},{"id":"euro-review","type":"currency","parameters":{"currency":"EUR"}},{"id":"manual-review","type":"metadata-flag","parameters":{"flag":"manualReview"}}]'
```

```sh
npm ci
docker compose up -d --wait postgres redis
npm run db:migrate
npm start
```

`DATABASE_URL` overrides the individual PostgreSQL settings when supplied. The migration runner records applied files in `schema_migrations`. Apply migrations to the same database the API will use. Check the API with `GET /health/live` and PostgreSQL readiness with `GET /health/ready`.

Bootstrap the first super administrator with `POST /auth/bootstrap`, then remove `AUTH_BOOTSTRAP_TOKEN` from the environment. The inventory and order guide covers bootstrap, login, tenant membership, inventory creation, and wallet funding prerequisites. [Inventory and order curl guide](docs/inventory-order-curl-guide.md)

## Approval rules

Set `APPROVAL_RULES_JSON` before startup. It defaults to `[]`. Rules have unique IDs and may include a `tenantId` to target one tenant. Every matching rule creates one sequential step in configuration order. The workflow stores the steps when the order is placed.

| Type | Parameters | Matches when |
| --- | --- | --- |
| `amount-threshold` | `currency`, `minorUnits` as a positive integer string | Currency matches and the amount meets or exceeds the threshold |
| `currency` | `currency` | The order uses that currency |
| `metadata-flag` | `flag` | The caller sends that flag with the boolean value `true` |

Use metadata flags for opt-in review and amount or currency for mandatory policy. Register a new evaluator in the `RULE_EVALUATORS` provider array to extend the policy engine.

## Walk through an approval

With the example rules, submit a funded USD order for 10,000 minor units and opt in to manual review. Set `TOKEN` to the wallet owner's login token, `APPROVER_TOKEN` to an eligible user's token, and `WALLET_ID` and `SKU` to resources in the selected tenant. The examples use Bash and require `jq`.

```sh
BASE=http://localhost:3000
TENANT=tenant-1

ORDER=$(curl -fsS -X POST "$BASE/orders" \
  -H "Authorization: Bearer $TOKEN" -H "X-Tenant-Id: $TENANT" \
  -H 'Idempotency-Key: demo-order-1' -H 'Content-Type: application/json' \
  -d "{\"inventoryItemId\":\"$SKU\",\"quantity\":1,\"metadata\":{\"manualReview\":true},\"payment\":{\"id\":\"demo-payment-1\",\"walletId\":\"$WALLET_ID\",\"description\":\"Demo order\",\"amount\":{\"currency\":\"USD\",\"minorUnits\":\"10000\"}}}")
ORDER_ID=$(printf '%s' "$ORDER" | jq -r .id)

curl -fsS "$BASE/approvals/$ORDER_ID" \
  -H "Authorization: Bearer $APPROVER_TOKEN" -H "X-Tenant-Id: $TENANT"

for STEP in 1 2; do
  curl -fsS -X POST "$BASE/approvals/$ORDER_ID/decisions" \
    -H "Authorization: Bearer $APPROVER_TOKEN" -H "X-Tenant-Id: $TENANT" \
    -H "Idempotency-Key: demo-approval-$STEP" -H 'Content-Type: application/json' \
    -d "{\"step\":$STEP,\"decision\":\"APPROVE\",\"reason\":\"Policy checks complete\"}"
done

curl -fsS "$BASE/orders/$ORDER_ID" \
  -H "Authorization: Bearer $TOKEN" -H "X-Tenant-Id: $TENANT"
```

Order creation returns HTTP 202 with `PENDING_APPROVAL` and a null `sagaId` when rules match. The final approval writes a durable saga job and returns its ID. Use `GET /orders/:id` to track asynchronous fulfillment. A `REJECT` decision on the current step ends the workflow and releases the wallet hold. Orders with no rule matches enter fulfillment immediately.

Approvers and tenant administrators can inspect workflows and decide orders in their selected tenant. Super administrators can select any tenant. A decision returns HTTP 200 and requires an idempotency key, the current step, and a reason. Stale steps and conflicting key reuse return HTTP 409. The workflow read includes the append-only audit history.

## Design and verification

- Tenant-scoped quota checks and wallet authorization happen before work is queued.
- A workflow row lock serializes decisions. The decision, audit record, order transition, saga job, and idempotency response share a PostgreSQL transaction.
- The saga compensates inventory reservations on payment failure. Ledger entries use integer minor units, balanced debits and credits, and append-only reversals.
- The outbox records fulfillment outcomes alongside state changes for retryable delivery.

```sh
npm run lint
npm run typecheck
npm run build
npm run test:unit
export INVENTORY_TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/finops_test
export QUOTA_TEST_REDIS_URL=redis://localhost:6379
npm run test:integration
npm run test:e2e
```

Create the dedicated `finops_test` PostgreSQL database before running the database suites. The suites apply migrations in isolated schemas. `QUOTA_TEST_REDIS_URL` enables the integration scenarios that exercise the Redis quota cache. GitHub Actions provisions both services and runs these checks on pushes and pull requests. [CI workflow](.github/workflows/ci.yml)

- [Architecture and test setup](docs/architecture.md)
- [Architecture decision records](docs/adr)
- [Tenant quota](docs/tenant-quota.md)
- [Ledger](docs/ledger.md)
