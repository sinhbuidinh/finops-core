# Architecture Specification — Commerce & FinOps Core

## 1. Overview & Architectural Goals

`commerce-finops-core` is a B2B Multi-Tenant Commerce and Financial Operations backend built on **NestJS**. It combines four bounded contexts into a single deployable **Modular Monolith** with strict **Hexagonal (Ports & Adapters)** boundaries:

1. **Tenant & Quota (`tenant-quota`)**: Multi-tenant isolation, subscription plans, rate limiting, and atomic usage quota enforcement.
2. **Approval Workflow (`approval-workflow`)**: Dynamic rule evaluation, multi-step approval routing, and immutable audit trails for high-value or policy-sensitive actions.
3. **Order & Fulfillment Saga (`fulfillment-saga`)**: Order lifecycle state machine, inventory reservation with concurrency control, and orchestrated compensation on failure.
4. **Double-Entry Ledger (`ledger`)**: Immutable double-entry accounting (`Debit === Credit`), monetary precision, idempotency, and settlement tracking.

### Core Engineering Goals
* **Domain Purity**: Business rules, invariants, and state transitions live in framework-agnostic TypeScript (`domain/`), free of `@nestjs/*`, ORM decorators, or transport types.
* **Data Integrity Under Concurrency**: Prevent double-spending, overselling, and duplicate mutations via idempotency keys, database locks, and transactional outbox delivery.
* **Evolvability (SOLID)**: New payment providers, approval rules, or saga steps can be added without modifying existing core orchestration or domain logic.
* **Operability & Testability**: Fast unit tests for domain/use-cases, isolated integration tests against real PostgreSQL/Redis, structured logging with `correlationId`, and health checks.

---

## 2. High-Level Architecture

### 2.1 Modular Monolith + Hexagonal Layering

Each module is organized into four concentric layers with strict inward dependency direction:

```text
[Presentation / Interfaces] ──► HTTP Controllers, Guards, Interceptors, DTOs
    │
    ▼
[Application Layer] ──► Use Cases, Command/Query Handlers, Saga Orchestrator, Ports
    │
    ▼
[Domain Layer] ──► Entities, Value Objects, State Machines, Domain Events, Policy Interfaces
    ▲
    │ (implements Ports)
[Infrastructure Layer] ──► PostgreSQL/ORM Repositories, Redis Adapters, BullMQ Workers, Outbox Relay
```
Dependency Rule: Inner layers never import from outer layers.
Domain has zero external runtime dependencies beyond standard TypeScript/language primitives.

### 2.2 End-to-End Request & Event Flow

```mermaid
sequenceDiagram
    autonumber
    participant Client
    participant API as NestJS API (Guard & Controller)
    participant Quota as Tenant & Quota Module
    participant Order as Fulfillment Saga Module
    participant Workflow as Approval Workflow Module
    participant Ledger as Double-Entry Ledger Module
    participant Outbox as Outbox Relay & Worker

    Client->>API: POST /orders (Idempotency-Key, X-Tenant-Id)
    API->>Quota: Admit request
    API->>Order: Create order
    Order->>Quota: Consume quota in placement transaction
    Order->>Ledger: Authorize wallet hold
    Order->>Workflow: Evaluate configured rules

    alt Rules match
        Order->>Workflow: Persist matched steps and start audit entry
        API-->>Client: 202 Accepted (PENDING_APPROVAL)
        loop Current step until final decision
            Client->>API: POST /approvals/:id/decisions
            API->>Order: Submit approval decision
            Order->>Workflow: Lock workflow, record decision and append audit
            alt Rejection
                Order->>Ledger: Release hold with REJECTED transition
            else Final approval
                Order->>Order: Transition to APPROVED and persist saga job
            end
            API-->>Client: 200 OK
        end
    else No rules match
        Order->>Order: Persist approved order and saga job
        API-->>Client: 202 Accepted (APPROVED)
    end

    opt Saga job queued
        Order->>Order: Worker claims job and reserves inventory
        Order->>Ledger: Capture hold and post balanced journal entry
        alt Fulfillment fails after retries
            Order->>Order: Compensate and mark FAILED
        else Fulfillment succeeds
            Order->>Order: Mark CONFIRMED
        end
        Order->>Outbox: Record fulfillment outcome in state transaction
        Outbox->>Outbox: Deliver with retry and dead-letter handling
    end
```

## 3. Cross-Cutting Technical Patterns
### 3.1 Monetary Representation (Money Value Object)
* Never use IEEE-754 floating-point numbers (number with decimals) for currency amounts.

* Store minor units (bigint for cents/smallest currency unit) alongside ISO-4217 currency code (USD, VND, JPY).

* Enforce currency equality on arithmetic operations (add, subtract, allocate) in the Money value object.

### 3.2 Idempotency for Mutating Endpoints
- State-changing endpoints (POST /orders, POST /ledger/entries, POST /approvals/:id/decisions) require an Idempotency-Key header.

- Execution flow:

1. Scope the key to the tenant and operation and fingerprint the request. Approval decisions include the authenticated actor in the fingerprint.

2. Check idempotency store:

* If COMPLETED with matching fingerprint: return cached response status and body without re-executing business logic.

* If COMPLETED with mismatched fingerprint: return 409 Conflict / 422 Unprocessable Entity.

* If IN_PROGRESS: return 409 Conflict (concurrent duplicate request).

3. Persist response atomically upon completion; release lock on failure if safe to retry.

### 3.3 Transactional Outbox Pattern
* Domain state changes and outbox event records are persisted inside the same database transaction.

* A background relay/worker fetches unpublished outbox rows (FOR UPDATE SKIP LOCKED), publishes them to the message bus/queue, marks them PUBLISHED, and moves repeatedly failing messages to a Dead-Letter state after exponential backoff.

* Downstream consumers remain idempotent by tracking processed eventId values.

### 3.4 Concurrency & Locking Strategy
* **Double-Entry Ledger:** Enforce balanced entries in JournalEntry.create() (sum(DEBIT) === sum(CREDIT)). Use database transactions (SERIALIZABLE or row-level locks on accounts where strict ordering is needed) and unique constraints on (tenant_id, idempotency_key).

* **Inventory Reservation:** Use Optimistic Locking (version column) for low-to-moderate contention SKUs, or pessimistic row locking (SELECT ... FOR UPDATE) / atomic conditional updates (WHERE available_qty >= :qty) for hot SKUs.

* **Quota & Rate Limiting:** PostgreSQL atomically updates rate windows and monthly order usage. Redis caches exhausted windows by tenant plan revision and falls back to PostgreSQL when unavailable.

### 3.5 Error Handling & Observability
* **Domain / Application Errors:** Represent expected business failures explicitly (e.g., Result<T, DomainError> or typed domain exceptions mapped cleanly in an HTTP Exception Filter) rather than leaking raw ORM/driver errors.

* **Structured Logging:** The API uses a JSON logger and request correlation IDs through AsyncLocalStorage.

* **Health & Metrics:** The API exposes `/health/live` and `/health/ready`, which checks PostgreSQL.

## 4. SOLID Principles in Practice
|Principle|Concrete Implementation in This Codebase|
|---------|----------------------------------------|
|Single Responsibility (SRP)|Controllers handle HTTP transport only; Use Cases coordinate one business flow; State Machines validate transitions; Validators enforce domain invariants; Repositories handle persistence.|
|Open/Closed (OCP)|"ApprovalRuleEvaluator implementations (amount threshold| department| risk score) and SagaStep implementations are registered via DI providers without altering existing engine loops."|
|Liskov Substitution (LSP)|"Any implementation of a port (e.g., PaymentGatewayPort, QuotaStorePort, ApproverResolverPort) honors the contract's preconditions, postconditions, and error semantics."|
|Interface Segregation (ISP)|"Split large capabilities into focused ports (e.g., QuotaReaderPort vs. QuotaUsagePort, LedgerQueryPort vs. LedgerPostingPort) so consumers only depend on methods they use."|
|Dependency Inversion (DIP)|Application and Domain layers define port interfaces and injection tokens; Infrastructure provides concrete implementations bound in NestJS module providers.|

## 5. Directory & Module Layout

```layout
src/
├── shared/
│   ├── domain/                  # Base Entity, AggregateRoot, DomainEvent, Money VO, Result, Errors
│   ├── application/             # UnitOfWork port, Clock port, Idempotency port, EventPublisher port
│   └── infrastructure/
│       ├── config/              # Typed env validation (Zod / Joi / ConfigModule)
│       ├── database/            # Prisma/TypeORM client, UnitOfWork, migrations
│       ├── idempotency/         # Idempotency interceptor & DB/Redis store
│       ├── outbox/              # Outbox entity, repository, relay processor
│       ├── observability/       # AsyncLocalStorage context, correlationId middleware, logger, health
│       └── presentation/        # Global HTTP exception filter, standard error envelope
├── modules/
│   ├── tenant-quota/            # Tenants, plans, rate limits, quota evaluation & consumption
│   ├── approval-workflow/       # Dynamic rules, approval instances, decisions, audit trail
│   ├── fulfillment-saga/        # Orders, state machine, inventory reservation, saga & compensation
│   └── ledger/                  # Chart of accounts, balanced journal entries, account balances
├── app.module.ts
└── main.ts
```

## 6. Testing Strategy
* **Unit tests:** Colocated `*.spec.ts` files cover domain entities, value objects, rule evaluators, and use cases with mocked ports.

* **Integration Tests (test/integration/):** Test repositories, optimistic/pessimistic locking, idempotency store, and transactional outbox against real PostgreSQL and Redis instances (via Docker Compose or Testcontainers).

* **End-to-end tests:** The `test/*.e2e-spec.ts` files exercise HTTP and PostgreSQL-backed order flows, including sequential approval, rejection, and compensation.

### 6.1 Running Tests with Docker Compose

Run commands from the repository root. The Compose `api` service contains Node.js, dependencies, and the project files; PostgreSQL is reachable from it as `postgres` (not `localhost` or `127.0.0.1`). Start the dependencies and API first:

```sh
docker compose up -d postgres redis api
docker compose ps
```

Run the full unit and integration test suite in the API container:

```sh
docker compose exec -T api npm test
```

Run unit, integration, and end-to-end test files together with `npm run test:all`.
Vitest runs files in parallel, and each PostgreSQL-backed suite uses its own
temporary schema. Use the database and Redis settings below to enable those tests.

Run focused suites using the package scripts:

```sh
docker compose exec -T api npm run test:ledger
docker compose exec -T api npm run test:inventory
docker compose exec -T api npm run test:fulfillment-saga
```

PostgreSQL-backed integration tests and the order flow e2e test require `INVENTORY_TEST_DATABASE_URL`. When running inside Compose, use the `postgres` service hostname and the credentials for a dedicated test database. Create that database before testing. Set `QUOTA_TEST_REDIS_URL=redis://redis:6379` for the Redis integration scenarios. Supply the database URL for a test run without changing `.env`:

```sh
docker compose exec -T \
  -e INVENTORY_TEST_DATABASE_URL='postgresql://<DB_USER>:<DB_PASSWORD>@postgres:5432/<TEST_DATABASE>' \
  api npm run test:e2e
```

Replace the placeholders with the local `.env` values. The e2e test creates a unique temporary schema, applies the SQL migrations there, exercises the HTTP order flow and saga worker, then drops the schema. It does not use or clear the application's normal database tables. To run only that test file:

```sh
docker compose exec -T \
  -e INVENTORY_TEST_DATABASE_URL='postgresql://<DB_USER>:<DB_PASSWORD>@postgres:5432/<TEST_DATABASE>' \
  api npx vitest run --config ./vitest.config.e2e.ts test/order-funds-inventory.e2e-spec.ts
```

Vitest output reports skipped database suites when the test URL is missing. Check service readiness with `docker compose ps` and API/database logs with `docker compose logs api postgres` if a test cannot connect. The `api` service bind-mounts the working tree, so edits on the host are visible in the container; restart or rebuild it after changing dependencies or the Docker image.

## 7. Architecture Decision Records (ADRs)
Maintain concise decision logs under docs/adr/:

* **docs/adr/001-modular-monolith-hexagonal.md** — Why modular monolith with strict module boundaries before microservices.

* **docs/adr/002-transactional-outbox-pattern.md** — Durable event delivery through the outbox and relay.

* **docs/adr/003-double-entry-ledger-immutability.md** — Why ledger entries are append-only/reversals-only with integer minor units.

* **docs/adr/004-orchestration-saga-over-choreography.md** — Centralized order fulfillment and compensation.
* **docs/adr/005-rule-driven-approval-workflows.md** — Sequential approvals, transactional saga handoff, and append-only audit entries.
