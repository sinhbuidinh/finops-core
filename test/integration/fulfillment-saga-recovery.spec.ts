import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { requestContext } from '../../src/common/request-context.js';
import { OutboxEventBus } from '../../src/shared/infrastructure/outbox/outbox-event-bus.js';
import { OutboxRelayWorker } from '../../src/shared/infrastructure/outbox/outbox-relay.worker.js';
import { OutboxRepository } from '../../src/shared/infrastructure/outbox/outbox-repository.js';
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
  let worker: FulfillmentSagaWorker;
  let saga: FulfillmentSaga;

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
      '022_wallet_payment_holds.sql', '024_correlation_id.sql',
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
    saga = new FulfillmentSaga([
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
    const firstAttempt = await pool.query('SELECT correlation_id FROM fulfillment_saga_jobs WHERE saga_id = $1', [sagaId]);
    const correlationId = firstAttempt.rows[0]?.correlation_id;
    expect(correlationId).toMatch(/^[0-9a-f-]{36}$/);
    await expect(inventory.getItem(prefix, `${prefix}-sku`)).resolves.toMatchObject({ reservedQty: 0, availableQty: 4 });
    const retry = await pool.query(
      "UPDATE fulfillment_saga_jobs SET available_at = now(), payload = payload - 'actorUserId' WHERE saga_id = $1 RETURNING state",
      [sagaId],
    );
    expect(retry.rows[0]?.state).toBe('PENDING');
    await new FulfillmentSagaWorker(pool, saga).runOnce();
    const event = await pool.query('SELECT correlation_id FROM outbox_events WHERE aggregate_id = $1', [orderId]);
    expect(event.rows).toEqual([{ correlation_id: correlationId }]);
    await expect(inventory.getItem(prefix, `${prefix}-sku`)).resolves.toMatchObject({ reservedQty: 2, availableQty: 2 });
    await expect(ledgerRepository.findById(entryId)).resolves.toMatchObject({ id: entryId });
    const entryCount = await pool.query('SELECT count(*)::int AS count FROM journal_entries WHERE entry_id = $1', [entryId]);
    expect(entryCount.rows[0]?.count).toBe(1);
    const order = await pool.query('SELECT state FROM fulfillment_orders WHERE id = $1', [orderId]);
    expect(order.rows[0]?.state).toBe(OrderState.CONFIRMED);
  });

  it('claims concurrent saga jobs with separate IDs and retains them on retry', async () => {
    const jobs = [
      { sagaId: randomUUID(), orderId: randomUUID(), correlationId: null },
      { sagaId: randomUUID(), orderId: randomUUID(), correlationId: 'parallel-saga-two' },
    ];
    for (const job of jobs) {
      await pool.query('INSERT INTO fulfillment_saga_jobs (saga_id, order_id, payload, correlation_id) VALUES ($1, $2, $3, $4)', [
        job.sagaId, job.orderId, { orderId: job.orderId }, job.correlationId,
      ]);
      await pool.query('INSERT INTO fulfillment_orders (id, tenant_id, state, saga_id, payload) VALUES ($1, $2, $3, $4, $5)', [
        job.orderId, prefix, OrderState.APPROVED, job.sagaId, { orderId: job.orderId },
      ]);
    }
    const seen = new Map<string, string | undefined>();
    const execution = new FulfillmentSaga([{
      name: 'test-retry',
      async execute(context) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        seen.set(context.sagaId, requestContext.getStore()?.correlationId);
        throw new Error('retry');
      },
      async compensate() {},
    }]);
    const poll = () => new FulfillmentSagaWorker(pool, execution).runOnce();
    await Promise.all([poll(), poll()]);
    const legacyId = seen.get(jobs[0].sagaId);
    expect(legacyId).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen.get(jobs[1].sagaId)).toBe(jobs[1].correlationId);
    const firstAttempt = new Map(seen);
    seen.clear();
    await pool.query('UPDATE fulfillment_saga_jobs SET available_at = now() WHERE saga_id = ANY($1::uuid[])', [jobs.map((job) => job.sagaId)]);
    await Promise.all([poll(), poll()]);
    expect(seen).toEqual(firstAttempt);
  });

  it('persists a legacy outbox ID across delivery retry and isolates concurrent handlers', async () => {
    const repository = new OutboxRepository(pool);
    const bus = new OutboxEventBus();
    const eventName = 'CorrelationTest';
    const legacyEventId = randomUUID();
    const modernEventId = randomUUID();
    const modernId = 'parallel-outbox-two';
    await pool.query('INSERT INTO outbox_events (event_id, aggregate_id, event_name, payload, occurred_at) VALUES ($1, $2, $3, $4, now())', [
      legacyEventId, orderId, eventName, {},
    ]);
    const client = await pool.connect();
    try {
      await requestContext.run({ correlationId: modernId }, () => repository.enqueue(client, {
        eventId: modernEventId, aggregateId: orderId, eventName, payload: {}, occurredAt: new Date(),
      }));
    } finally {
      client.release();
    }
    const deliveries = new Map<string, (string | undefined)[]>();
    bus.subscribe(eventName, async (event) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const ids = deliveries.get(event.eventId) ?? [];
      ids.push(requestContext.getStore()?.correlationId);
      deliveries.set(event.eventId, ids);
      if (event.eventId === legacyEventId && event.attempts === 1) throw new Error('retry');
    });
    bus.subscribe('FulfillmentSagaCOMPLETED', () => undefined);
    await new OutboxRelayWorker(repository, bus).runOnce();
    const first = await pool.query('SELECT correlation_id, state FROM outbox_events WHERE event_id = $1', [legacyEventId]);
    const legacyId = first.rows[0]?.correlation_id;
    expect(legacyId).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.rows[0]?.state).toBe('PENDING');
    expect(deliveries.get(modernEventId)).toEqual([modernId]);
    await pool.query('UPDATE outbox_events SET available_at = now() WHERE event_id = $1', [legacyEventId]);
    await new OutboxRelayWorker(repository, bus).runOnce();
    expect(deliveries.get(legacyEventId)).toEqual([legacyId, legacyId]);
    const last = await pool.query('SELECT correlation_id, state FROM outbox_events WHERE event_id = $1', [legacyEventId]);
    expect(last.rows).toEqual([{ correlation_id: legacyId, state: 'PUBLISHED' }]);
  });

  it('replays an expired dead-letter event with its original event and correlation IDs', async () => {
    const eventId = randomUUID();
    const eventName = 'RecoveryDrill';
    await pool.query(
      `INSERT INTO outbox_events (
         event_id, aggregate_id, event_name, payload, occurred_at, state, attempts, locked_at, locked_by
       ) VALUES ($1, $2, $3, '{}', now(), 'PROCESSING', 100, now() - interval '1 day', gen_random_uuid())`,
      [eventId, orderId, eventName],
    );

    const repository = new OutboxRepository(pool);
    const bus = new OutboxEventBus();
    const relay = new OutboxRelayWorker(repository, bus);
    await relay.runOnce();
    const deadLetter = await pool.query('SELECT state, correlation_id FROM outbox_events WHERE event_id = $1', [eventId]);
    expect(deadLetter.rows[0]).toMatchObject({ state: 'DEAD_LETTER', correlation_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    const correlationId = deadLetter.rows[0].correlation_id as string;

    const delivered = vi.fn((event) => {
      expect(event).toMatchObject({ eventId, correlationId, attempts: 1 });
      expect(requestContext.getStore()?.correlationId).toBe(correlationId);
    });
    bus.subscribe(eventName, delivered);
    const requeue = (id: string) => pool.query(
      `UPDATE outbox_events
       SET state = 'PENDING', attempts = 0, available_at = now(),
           locked_at = NULL, locked_by = NULL, last_error = NULL
       WHERE event_id = $1::uuid AND correlation_id = $2 AND state = 'DEAD_LETTER'
       RETURNING event_id, correlation_id, state`,
      [eventId, id],
    );
    expect((await requeue('other-correlation')).rowCount).toBe(0);
    expect((await requeue(correlationId)).rows).toEqual([
      { event_id: eventId, correlation_id: correlationId, state: 'PENDING' },
    ]);
    expect((await requeue(correlationId)).rowCount).toBe(0);
    await relay.runOnce();
    expect(delivered).toHaveBeenCalledOnce();
    const published = await pool.query('SELECT state, correlation_id FROM outbox_events WHERE event_id = $1', [eventId]);
    expect(published.rows).toEqual([{ state: 'PUBLISHED', correlation_id: correlationId }]);
  });
});
