import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { FulfillmentSaga } from '../../src/modules/fulfillment-saga/application/fulfillment-saga.js';
import { OrderState } from '../../src/modules/fulfillment-saga/domain/order-state-machine.js';
import { ReserveInventoryStep, SettleLedgerPaymentStep } from '../../src/modules/fulfillment-saga/application/saga-steps.js';
import { LedgerPostingAdapter } from '../../src/modules/fulfillment-saga/infrastructure/ledger-posting.adapter.js';
import { FulfillmentSagaWorker } from '../../src/modules/fulfillment-saga/infrastructure/fulfillment-saga.worker.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { PostgresInventoryRepository } from '../../src/modules/inventory/infrastructure/postgres-inventory.repository.js';
import { LedgerService } from '../../src/modules/ledger/ledger.service.js';
import { PostJournalEntryUseCase } from '../../src/modules/ledger/application/post-journal-entry.use-case.js';
import { ReverseJournalEntryUseCase } from '../../src/modules/ledger/application/reverse-journal-entry.use-case.js';
import { PostgresLedgerEntryRepository } from '../../src/modules/ledger/infrastructure/postgres-ledger-entry.repository.js';
import { describeWithTestDatabase, testDatabaseUrl } from '../helpers/test-database.js';

describeWithTestDatabase('fulfillment saga PostgreSQL recovery', () => {
  const schema = `fulfillment_saga_it_${randomUUID().replaceAll('-', '')}`;
  const adminPool = new Pool({ connectionString: testDatabaseUrl });
  let pool: Pool;
  let inventory: InventoryService;
  let ledgerRepository: PostgresLedgerEntryRepository;
  let adapter: LedgerPostingAdapter;
  const prefix = `saga-it-${randomUUID()}`;
  const sagaId = randomUUID();
  const orderId = randomUUID();
  const ownerUserId = randomUUID();
  const entryId = `${prefix}-entry`;
  let walletId: string;
  let worker!: FulfillmentSagaWorker;

  beforeAll(async () => {
    await adminPool.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}`, max: 5 });
    for (const migration of [
      '001_reliability_tables.sql', '002_ledger.sql', '003_inventory.sql', '004_fulfillment_saga.sql',
      '005_fulfillment_orders.sql', '006_idempotent_stock_reservations.sql', '007_tenant_scoped_inventory.sql',
      '009_auth_users.sql', '010_tenant_user_roles.sql', '012_ledger_account_balances.sql',
      '013_tenant_wallet_ledger.sql', '014_wallet_uuid_ids.sql', '015_ledger_account_uuid_and_nonnegative_balances.sql',
      '016_wallet_ownership.sql', '017_journal_business_references.sql', '018_validate_journal_references.sql',
      '019_platform_ledger_account_scope.sql', '020_tenant_ledger_idempotency.sql',
      '022_wallet_payment_holds.sql',
    ]) {
      await pool.query(readFileSync(join(process.cwd(), 'src/shared/infrastructure/database/migrations', migration), 'utf8'));
    }
    inventory = new InventoryService(new PostgresInventoryRepository(pool));
    ledgerRepository = new PostgresLedgerEntryRepository(pool);
    const ledger = new LedgerService(
      new PostJournalEntryUseCase(ledgerRepository),
      new ReverseJournalEntryUseCase(ledgerRepository),
      ledgerRepository,
    );
    adapter = new LedgerPostingAdapter(ledger);
    await pool.query('INSERT INTO auth_users (id, username, password_hash, role) VALUES ($1, $2, $3, $4)', [ownerUserId, `${prefix}@example.test`, 'unused', 'member']);
    await pool.query('INSERT INTO auth_user_tenants (user_id, tenant_id, role) VALUES ($1, $2, $3)', [ownerUserId, prefix, 'operator']);
    const wallet = await ledgerRepository.createWallet({ tenantId: prefix, name: 'Saga wallet', ownerUserId });
    walletId = wallet.walletId;
    await pool.query(
      'INSERT INTO ledger_account_balances (account_id, currency, balance_minor_units) VALUES ($1, $2, $3)',
      [wallet.ledgerAccountId, 'USD', '500'],
    );
    await inventory.createItem({ tenantId: prefix, id: `${prefix}-sku`, totalQty: 4 });
    const saga = new FulfillmentSaga([
      new ReserveInventoryStep(inventory),
      new SettleLedgerPaymentStep({
        postWalletPayment: async (...args: Parameters<LedgerPostingAdapter['postWalletPayment']>) => {
          const posted = await adapter.postWalletPayment(...args);
          if (loseFirstResponse) {
            loseFirstResponse = false;
            throw new Error('ledger response lost after commit');
          }
          return posted;
        },
        reverse: adapter.reverse.bind(adapter),
      }),
    ]);
    worker = new FulfillmentSagaWorker(pool, saga);
  });

  let loseFirstResponse = true;

  afterAll(async () => {
    await pool?.end();
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await adminPool.end();
  });

  it('recovers a lost ledger response even when an older queued job has no recorded actor', async () => {
    const payload = {
      sagaId, orderId, tenantId: prefix, actorUserId: ownerUserId, inventoryItemId: `${prefix}-sku`, quantity: 2,
      payment: {
        id: entryId, description: 'Integration order payment', postedAt: new Date().toISOString(),
      walletId, amount: { minorUnits: '500', currency: 'USD' },
      },
    };
    await pool.query('INSERT INTO fulfillment_saga_jobs (saga_id, order_id, payload) VALUES ($1, $2, $3)', [sagaId, orderId, payload]);
    await pool.query('INSERT INTO fulfillment_orders (id, tenant_id, state, saga_id, payload) VALUES ($1, $2, $3, $4, $5)', [orderId, prefix, OrderState.APPROVED, sagaId, payload]);

    await worker.runOnce();
    await expect(inventory.getItem(prefix, `${prefix}-sku`)).resolves.toMatchObject({ reservedQty: 0, availableQty: 4 });
    const retry = await pool.query(
      "UPDATE fulfillment_saga_jobs SET available_at = now(), payload = payload - 'actorUserId' WHERE saga_id = $1 RETURNING state",
      [sagaId],
    );
    expect(retry.rows[0]?.state).toBe('PENDING');
    await worker.runOnce();
    await expect(inventory.getItem(prefix, `${prefix}-sku`)).resolves.toMatchObject({ reservedQty: 2, availableQty: 2 });
    await expect(ledgerRepository.findById(entryId)).resolves.toMatchObject({ id: entryId });
    const entryCount = await pool.query('SELECT count(*)::int AS count FROM journal_entries WHERE entry_id = $1', [entryId]);
    expect(entryCount.rows[0]?.count).toBe(1);
    const order = await pool.query('SELECT state FROM fulfillment_orders WHERE id = $1', [orderId]);
    expect(order.rows[0]?.state).toBe(OrderState.CONFIRMED);
  });
});
