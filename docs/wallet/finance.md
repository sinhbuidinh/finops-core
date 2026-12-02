# Finance role and direct journal posting

`POST /ledger/entries`, `POST /ledger/entries/:entryId/reversals`, and `GET /ledger/accounts/:accountId/balance` require the caller's role for the selected tenant to be `finance_manager`, `tenant_admin`, or `super_admin`. For a regular tenant user, `finance_manager` is the role intended for finance staff. `operator` and `approver` receive `403 Forbidden` on direct journal posting or reversal.

## Assign the finance role

Use a tenant administrator or super administrator token to assign the user the finance role for the target tenant:

```sh
curl -i -X PATCH "$BASE_URL/auth/tenants/$TENANT_ID/users/$USER_ID" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"role":"finance_manager"}'
```

The user's existing login token can then be used with `X-Tenant-Id: $TENANT_ID`; the API reloads membership and role from PostgreSQL on each request.

## Read an internal ledger account balance

This route requires a finance manager, tenant admin, or super admin token. `ACCOUNT_ID` is the internal UUID from trusted finance/accounting records; wallet clients should use the wallet balance route instead.

```sh
curl -i "$BASE_URL/ledger/accounts/$ACCOUNT_ID/balance" \
  -H "Authorization: Bearer $FINANCE_TOKEN" \
  -H "X-Tenant-Id: $TENANT_ID"
```

## Wallet owner balance access

The user who creates a wallet is recorded as its owner. That user can read its balance using the public wallet ID, without a finance role or internal account ID:

```sh
curl -i "$BASE_URL/ledger/wallets/$WALLET_ID/balance" \
  -H "Authorization: Bearer $OWNER_TOKEN" \
  -H "X-Tenant-Id: $TENANT_ID"
```

The owner must be a member of the selected tenant. Tenant finance managers, tenant admins, and super admins may also read tenant wallets for support and reconciliation. Other tenant users cannot read that wallet's balance.

Order payments require wallet ownership. The API records the authenticated owner when it accepts the order, and the settlement transaction verifies that ownership again before debiting the wallet. Previously queued orders without a recorded actor can replay an already committed payment while its idempotency record is valid. They require a new order from the wallet owner if payment has yet to post.

The response is an array with one row per currency. Each row includes `accountId`, `accountName`, `accountType`, `currency`, and `balanceMinorUnits`. The amount is a signed normal balance in minor units. Positive is a debit-normal balance for `ASSET`/`EXPENSE` accounts and a credit-normal balance for `LIABILITY`/`EQUITY`/`REVENUE` accounts. A wallet is an `ASSET` account, so a positive wallet balance means funds recorded in that wallet; a negative value is not expected because wallet postings enforce a nonnegative balance. This endpoint currently reports posted ledger funds, and for a wallet those posted funds are the spendable amount enforced by posting. There is no separate pending or authorized balance yet. Do not sum rows with different currencies.

## Posting permissions and references

Generic journal entries and reversals are finance operations, restricted to `finance_manager`, `tenant_admin`, or `super_admin` in the selected tenant. Wallet creation is available to an authenticated tenant member and records that member as owner. Wallet balance reads follow the owner/support rules above. There is no public wallet-funding endpoint: journal posting must not be used to represent an unconfirmed deposit. Funding should be added as a dedicated operation driven by a confirmed provider or bank event, with explicit settlement state and finance permissions.

Entries may include an optional structured `reference` alongside the human-readable description, for example `{"type":"provider_transaction","id":"txn_123"}`. Use stable source IDs such as `order`, `payment`, `provider_transaction`, or `bank_statement`; reversals retain the original reference and also expose `reversalOfEntryId`. Do not put machine identifiers only in descriptions or line memos.

Account existence, tenant ownership, single-currency entries, and balanced debits/credits are enforced at posting. As the chart of accounts grows, add explicit account currency support and operation-specific account/type rules (for example, which wallet, clearing, fee, and revenue accounts a payment operation may combine). Those policies must be checked in the posting transaction so account setup changes cannot race the validation.

## Smoke test direct posting

This balanced, zero-net entry uses the same tenant-owned account on both lines. Replace `ACCOUNT_ID` with an existing account UUID from trusted finance records. It verifies the finance role and posting endpoint without crediting a wallet or representing a deposit. Use a unique journal entry ID and idempotency key each time.

```sh
curl -i -X POST "$BASE_URL/ledger/entries" \
  -H "Authorization: Bearer $FINANCE_TOKEN" \
  -H "X-Tenant-Id: $TENANT_ID" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: finance-smoke-001' \
  -d '{
    "id":"finance-smoke-001",
    "description":"Finance role posting smoke test",
    "lines":[
      {"accountId":"ACCOUNT_ID","side":"DEBIT","amount":{"minorUnits":"1","currency":"USD"}},
      {"accountId":"ACCOUNT_ID","side":"CREDIT","amount":{"minorUnits":"1","currency":"USD"}}
    ]
  }'
```

A successful request returns the posted entry. To verify the access restriction, repeat it with an `operator` or `approver` token; that request should return `403 Forbidden`.

Do not use direct journal posting to simulate wallet funding. Wallet credits must be tied to a confirmed bank or payment-provider event and retain that event's external transaction reference and settlement status. This repository does not yet include that provider integration.
