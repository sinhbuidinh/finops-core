# Ledger balance and wallet posting flow

## Current balance pattern

The ledger uses an append-only, double-entry journal with a synchronously maintained balance projection. `ledger_account_balances` stores the posted balance per account and currency. Balance responses return these amounts as strings in minor units.

| Field | Meaning |
| --- | --- |
| `postedMinorUnits` | Balance from committed journal entries. The existing `balanceMinorUnits` field returns the same value. |
| `pendingOutgoingMinorUnits` | Total of active order payment holds. |
| `availableMinorUnits` | Posted balance minus active outgoing holds. |

For assets and expenses, debits increase the normal balance and credits reduce it. Liabilities, equity, and revenue use the opposite sign. Wallet accounts are created as assets, so funding debits increase the spendable balance and payment credits reduce it.

Journal entries may carry an optional structured source `reference` (`type` and `id`) in addition to the description and line memos. Wallet payment entries use the payment ID as `reference`; callers with an order, provider transaction, or bank statement ID should use that stable ID when posting. Reversals retain the original source reference and link to the original entry through `reversalOfEntryId`.

## Wallet posting flow

1. The tenant-scoped API supplies an idempotency key and journal entry.
2. In one PostgreSQL transaction, the repository claims/locks the idempotency row, loads and locks all referenced ledger account rows in account ID order, and verifies tenant ownership (with an explicit platform scope and the `ORDER_CLEARING` system key for the platform clearing account).
3. For each wallet account and currency in the entry, the repository computes the signed balance delta. If the resulting available balance would be below zero, it fails with `INSUFFICIENT_WALLET_BALANCE` before inserting journal rows.
4. The repository inserts the immutable journal header and lines and upserts balance deltas in a stable account/currency order. The database balance trigger and foreign keys remain a second layer of validation.
5. The idempotency response and ledger changes commit together. Any error rolls back the journal, balance changes, and idempotency claim.

Wallet account row locks serialize competing spend attempts, including when the balance row for a currency does not exist yet. Therefore two individually valid requests cannot both spend the same starting balance. The lock also serializes funding and spending for that wallet.

## Order payment holds

Order creation authorizes the payment in the same transaction as the order and saga job. If available funds are insufficient, `POST /orders` returns HTTP 409 with `INSUFFICIENT_WALLET_BALANCE`. Order creation and direct ledger postings lock the same wallet account row, so both honor existing holds.

An order payment starts as `AUTHORIZED`. The settlement step moves it to `POSTED` and writes the journal entry in one transaction. A hold stays active during fulfillment retries and moves to `RELEASED` in the same transaction as a cancellation or terminal failure. Existing saga jobs created before migration `022_wallet_payment_holds.sql` use the direct posting flow.

## Known issues and failure modes to maintain

- **Funding reversals are subject to the available balance check.** If the amount has already been spent or reserved, the reversal can fail with `INSUFFICIENT_WALLET_BALANCE`. A provider integration needs an explicit recovery policy for this case.
- **Non-wallet accounts may have negative balances.** The new guard applies only to accounts registered in `wallets`. Other asset accounts can still go negative; decide account-specific minimum-balance rules before using them for authorization.
- **Provider-backed deposits and disputes need their own lifecycle.** Track incoming payments by provider transaction ID and settlement state when an integration is added. Define recovery for chargebacks that exceed available funds.
- **Hot accounts can contend.** Account rows are locked for each posting to protect wallet checks, and balance rows are updated synchronously. A high-volume shared wallet or clearing account can serialize writes and increase latency. Monitor lock waits; partition business flows/account design where feasible, or design a reservation/authorization ledger before adding unsafe read-side bypasses.
- **Projection drift needs operational recovery.** Journal rows are the accounting source of truth, but balance reads trust the projection. Add a reconciliation job that recomputes signed balances from journal lines, reports mismatches, and repairs them under a controlled maintenance procedure. Until that exists, restore/replay mistakes can leave balance reads wrong.
- **Integer range differs between layers.** Domain amounts use `bigint`, journal lines use PostgreSQL `BIGINT`, and aggregate balances use `NUMERIC(38,0)`. A single line larger than the database `BIGINT` limit fails at insert and rolls back; validate supported limits at the API boundary or migrate line amounts to `NUMERIC` if larger values are required.
- **Wallet balances are per currency.** A wallet can have multiple currency rows; callers must not sum them into one spendable amount or exchange currencies implicitly.
- **Internal writes without tenant context do not get tenant ownership filtering.** External controller paths pass a tenant ID. Keep repository writes tenant-scoped for request flows; internal/system callers must be reviewed explicitly.

## Verification

`test/integration/ledger-wallet-flow.spec.ts` covers ordinary balance persistence, rejection of an overspend without journal mutation, and concurrent spends against one wallet. These PostgreSQL integration cases run only when `INVENTORY_TEST_DATABASE_URL` is configured; otherwise Vitest skips them. The unit repository tests cover atomic transaction ordering and rollback behavior.
