import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { LedgerController } from '../../src/modules/ledger/ledger.controller.js';
import { LedgerService } from '../../src/modules/ledger/ledger.service.js';
import { PostJournalEntryUseCase } from '../../src/modules/ledger/application/post-journal-entry.use-case.js';
import { ReverseJournalEntryUseCase } from '../../src/modules/ledger/application/reverse-journal-entry.use-case.js';
import { PostgresLedgerEntryRepository } from '../../src/modules/ledger/infrastructure/postgres-ledger-entry.repository.js';
import { describeWithTestDatabase, testDatabaseUrl } from '../helpers/test-database.js';

describeWithTestDatabase('ledger wallet funding integration', () => {
  const schema = `ledger_wallet_it_${randomUUID().replaceAll('-', '')}`;
  const adminPool = new Pool({ connectionString: testDatabaseUrl });
  let pool: Pool;
  let controller: LedgerController;
  const walletAccountId = randomUUID();
  const fundingAccountId = randomUUID();
  const ownerUserId = randomUUID();
  const ownerRequest = { user: { id: ownerUserId, role: 'operator' } } as never;
  const financeRequest = { user: { id: ownerUserId, role: 'finance_manager' } } as never;
  let repository: PostgresLedgerEntryRepository;

  beforeAll(async () => {
    await adminPool.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
    for (const migration of [
      '001_reliability_tables.sql', '002_ledger.sql', '004_fulfillment_saga.sql', '005_fulfillment_orders.sql',
      '009_auth_users.sql', '010_tenant_user_roles.sql',
      '012_ledger_account_balances.sql', '013_tenant_wallet_ledger.sql', '014_wallet_uuid_ids.sql',
      '015_ledger_account_uuid_and_nonnegative_balances.sql', '016_wallet_ownership.sql',
      '017_journal_business_references.sql', '018_validate_journal_references.sql', '019_platform_ledger_account_scope.sql', '020_tenant_ledger_idempotency.sql',
      '022_wallet_payment_holds.sql',
    ]) {
      const sql = readFileSync(join(process.cwd(), 'src/shared/infrastructure/database/migrations', migration), 'utf8');
      await pool.query(sql);
    }

    repository = new PostgresLedgerEntryRepository(pool);
    const service = new LedgerService(
      new PostJournalEntryUseCase(repository),
      new ReverseJournalEntryUseCase(repository),
      repository,
    );
    controller = new LedgerController(service);
    await pool.query(`INSERT INTO auth_users (id, username, password_hash, role) VALUES ($1, 'ledger-wallet-it', 'unused', 'member')`, [ownerUserId]);
    await pool.query(`INSERT INTO auth_user_tenants (user_id, tenant_id, role) VALUES ($1, 'tenant-wallet-it', 'operator'), ($1, 'tenant-a', 'operator')`, [ownerUserId]);
    await pool.query(
      `INSERT INTO ledger_accounts (account_id, name, type, tenant_id) VALUES ($1, 'Integration wallet', 'ASSET', 'tenant-wallet-it'), ($2, 'Funding clearing', 'ASSET', 'tenant-wallet-it')`,
      [walletAccountId, fundingAccountId],
    );
  });

  afterAll(async () => {
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await adminPool.end();
  });

  it('posts funds into one account and returns its persisted balance', async () => {
    const fundingEntry = {
      id: `fund-${randomUUID()}`,
      description: 'Integration wallet funding',
      lines: [
        { accountId: walletAccountId, side: 'DEBIT', amount: { minorUnits: '7500', currency: 'USD' } },
        { accountId: fundingAccountId, side: 'CREDIT', amount: { minorUnits: '7500', currency: 'USD' } },
      ],
    };
    const idempotencyKey = `wallet-funding-${randomUUID()}`;

    const posted = await controller.postEntry('tenant-wallet-it', fundingEntry, idempotencyKey, financeRequest);
    const replayed = await controller.postEntry('tenant-wallet-it', fundingEntry, idempotencyKey, financeRequest);
    expect(replayed).toEqual(posted);
    await expect(controller.getBalance('tenant-wallet-it', walletAccountId, financeRequest)).resolves.toEqual([{
      accountId: walletAccountId,
      accountName: 'Integration wallet',
      accountType: 'ASSET',
      currency: 'USD',
      balanceMinorUnits: '7500',
      postedMinorUnits: '7500',
      availableMinorUnits: '7500',
      pendingOutgoingMinorUnits: '0',
    }]);
    await expect(controller.getBalance('tenant-wallet-it', fundingAccountId, financeRequest)).resolves.toMatchObject([{ balanceMinorUnits: '-7500', currency: 'USD' }]);
    await expect(controller.getBalance('tenant-other', walletAccountId, financeRequest)).rejects.toThrow();
    await expect(controller.postEntry('tenant-other', fundingEntry, `cross-tenant-${randomUUID()}`, financeRequest)).rejects.toThrow();

    const count = await pool.query('SELECT count(*)::int AS count FROM journal_entries WHERE entry_id = $1', [fundingEntry.id]);
    expect(count.rows[0]?.count).toBe(1);
  });

  it('rejects wallet spending beyond the persisted balance without writing a journal entry', async () => {
    const wallet = await controller.createWallet('tenant-wallet-it', { name: 'Spend test wallet' }, ownerRequest) as { walletId: string };
    const walletLedgerId = (await repository.findWallet(wallet.walletId, 'tenant-wallet-it'))!.ledgerAccountId;
    const fundId = `fund-${randomUUID()}`;
    await controller.postEntry('tenant-wallet-it', {
      id: fundId, description: 'Wallet funding',
      lines: [
        { accountId: walletLedgerId, side: 'DEBIT', amount: { minorUnits: '1000', currency: 'USD' } },
        { accountId: fundingAccountId, side: 'CREDIT', amount: { minorUnits: '1000', currency: 'USD' } },
      ],
    }, `fund-${randomUUID()}`, financeRequest);
    await expect(controller.postEntry('tenant-wallet-it', {
      id: `spend-${randomUUID()}`, description: 'Overspend',
      lines: [
        { accountId: fundingAccountId, side: 'DEBIT', amount: { minorUnits: '1001', currency: 'USD' } },
        { accountId: walletLedgerId, side: 'CREDIT', amount: { minorUnits: '1001', currency: 'USD' } },
      ],
    }, `spend-${randomUUID()}`, financeRequest)).rejects.toMatchObject({ code: 'INSUFFICIENT_WALLET_BALANCE' });
    await expect(controller.getBalance('tenant-wallet-it', walletLedgerId, financeRequest)).resolves.toMatchObject([{ balanceMinorUnits: '1000' }]);
  });

  it('serializes concurrent wallet spends so only one can consume the available balance', async () => {
    const wallet = await controller.createWallet('tenant-wallet-it', { name: 'Race test wallet' }, ownerRequest) as { walletId: string };
    const walletLedgerId = (await repository.findWallet(wallet.walletId, 'tenant-wallet-it'))!.ledgerAccountId;
    await controller.postEntry('tenant-wallet-it', {
      id: `fund-${randomUUID()}`, description: 'Wallet funding',
      lines: [
        { accountId: walletLedgerId, side: 'DEBIT', amount: { minorUnits: '700', currency: 'USD' } },
        { accountId: fundingAccountId, side: 'CREDIT', amount: { minorUnits: '700', currency: 'USD' } },
      ],
    }, `fund-${randomUUID()}`, financeRequest);
    const attempt = () => controller.postEntry('tenant-wallet-it', {
      id: `spend-${randomUUID()}`, description: 'Concurrent spend',
      lines: [
        { accountId: fundingAccountId, side: 'DEBIT', amount: { minorUnits: '500', currency: 'USD' } },
        { accountId: walletLedgerId, side: 'CREDIT', amount: { minorUnits: '500', currency: 'USD' } },
      ],
    }, `spend-${randomUUID()}`, financeRequest);
    const results = await Promise.allSettled([attempt(), attempt()]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    await expect(controller.getBalance('tenant-wallet-it', walletLedgerId, financeRequest)).resolves.toMatchObject([{ balanceMinorUnits: '200' }]);
  });

  it('maps wallets to same-tenant ledger accounts and hides another tenant balance', async () => {
    const wallet = await repository.createWallet({ tenantId: 'tenant-a', name: 'Tenant A wallet', ownerUserId });
    await expect(repository.findWallet(wallet.walletId, 'tenant-a')).resolves.toEqual({ walletId: wallet.walletId, ledgerAccountId: wallet.ledgerAccountId });
    await expect(repository.findWallet(wallet.walletId, 'tenant-b')).resolves.toBeNull();
    await expect(repository.getBalance(wallet.ledgerAccountId, 'tenant-b')).rejects.toThrow();
    await expect(pool.query(`INSERT INTO wallets (tenant_id, ledger_account_id) VALUES ($1, $2)`, ['tenant-b', wallet.ledgerAccountId])).rejects.toMatchObject({ code: '23514' });
  });

  it('isolates posting and reversal idempotency keys by tenant and operation', async () => {
    const tenants = ['tenant-wallet-it', 'tenant-a'];
    const accountIds = [walletAccountId, randomUUID()];
    await pool.query(
      "INSERT INTO ledger_accounts (account_id, name, type, tenant_id) VALUES ($1, 'Tenant A cash', 'ASSET', $2)",
      [accountIds[1], tenants[1]],
    );
    const key = randomUUID();
    const entries = tenants.map((tenant, index) => ({
      id: `tenant-idempotency-${tenant}`,
      description: 'Tenant-scoped journal entry',
      lines: ['DEBIT', 'CREDIT'].map((side) => ({
        accountId: accountIds[index], side, amount: { minorUnits: '1', currency: 'USD' },
      })),
    }));
    const post = () => Promise.all(tenants.map((tenant, index) =>
      controller.postEntry(tenant, entries[index], key, financeRequest)));
    const reverse = () => Promise.all(tenants.map((tenant, index) => {
      const id = entries[index]!.id;
      return controller.reverseEntry(tenant, id, { reversalEntryId: `${id}-reversed` }, key, financeRequest);
    }));

    const posted = await post();
    expect(posted.map(({ id }) => id)).toEqual(entries.map(({ id }) => id));
    await expect(post()).resolves.toEqual(posted);
    const reversed = await reverse();
    expect(reversed.map(({ reversalOfEntryId }) => reversalOfEntryId)).toEqual(entries.map(({ id }) => id));
    await expect(reverse()).resolves.toEqual(reversed);
  });
});
