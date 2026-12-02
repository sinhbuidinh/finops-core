# ADR-005 — Rule-driven order approvals

- **Status** — Accepted
- **Date** — 2026-12-02

## Decision

Compile deployment-configured policies on startup. Each matching rule produces one sequential approval step in configuration order. Orders store the matched rule IDs and step numbers with their workflow, so policy changes apply to new orders. Nest injects the evaluator array through `RULE_EVALUATORS`. An evaluator implements `ApprovalRuleEvaluator` and registers its class in the module's provider list.

Order creation consumes quota and authorizes payment in the same transaction that starts the workflow and writes its first audit entry. A pending order has a wallet hold and a null saga ID. An authorized approver names the current step in each decision. Rejection ends the workflow and releases the hold. Final approval writes the saga job and assigns its ID to the order. The existing worker claims the committed job.

Each decision transaction locks the tenant-scoped workflow row and commits the new workflow state, its audit entry, any order transition, and the idempotency response together. Audit entries record the authenticated actor, action, before and after state, step, reason, and a database timestamp. PostgreSQL blocks updates, deletes, and truncation of the audit table.

## Consequences

- Explicit step numbers prevent concurrent decisions for one step from spilling into the next.
- Funds stay on hold while the workflow is pending. Quota is consumed at placement, including for orders later rejected.
- Approver, tenant administrator, and super administrator roles can act within their authorized tenant scope. One eligible actor can approve multiple steps. The policy defines review steps and does not require distinct actors.
- Metadata flags supplied by the order caller are opt-in review triggers. Set mandatory policies on the order amount or currency.
- The approval response describes the decision at commit time. The order endpoint reports subsequent fulfillment progress.
