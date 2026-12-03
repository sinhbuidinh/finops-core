# Test plan

Vitest runs **test files** in parallel, up to the available worker limit. Tests within each file run sequentially by default. For example, `inventory-concurrency.spec.ts` can run alongside `fulfillment-saga-recovery.spec.ts`, while the inventory overselling test itself launches 24 simultaneous reservations to exercise PostgreSQL locking.

## Local commands

| Command | Files that can run in parallel |
| --- | --- |
| `npm run test:all` | Unit, integration, and end-to-end files in one Vitest run |
| `npm test` | Unit and integration files |
| `npm run test:unit` | Unit files, including migration script and test helper specs |
| `npm run test:integration` | The five files in `test/integration/` |
| `npm run test:e2e` | `app.e2e-spec.ts` and `order-funds-inventory.e2e-spec.ts` |

Use `npm run test:all -- --no-file-parallelism` to run one file at a time. PostgreSQL-backed tests require `INVENTORY_TEST_DATABASE_URL`. Set `QUOTA_TEST_REDIS_URL` to exercise Redis in the quota integration suite. See the [Docker Compose test setup](architecture.md#61-running-tests-with-docker-compose).

## CI

The `quality` job runs the unit files. The `database-tests` job runs the five integration files and both end-to-end files together with `npm run test:all -- test/integration .e2e-spec.ts`.

- Integration files cover fulfillment saga recovery, inventory concurrency, ledger migration upgrades, ledger wallet flow, and tenant quota.
- End-to-end files cover the app HTTP routes and the PostgreSQL-backed order, funds, and inventory flow.

Each PostgreSQL-backed suite uses its own temporary schema, so migrations and cleanup stay scoped to that suite. The ledger migration upgrade suite creates a fresh schema for each test case.

In one local Docker comparison with PostgreSQL and Redis enabled, all 308 tests across 62 files passed in both runs. The parallel run took 55.2 seconds, compared with 80.9 seconds with file parallelism disabled.
