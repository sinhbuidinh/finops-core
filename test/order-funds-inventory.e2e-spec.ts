import { createTenantToken } from './helpers/tenant-token.js';
import { Test, type TestingModule } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { App } from 'supertest/types.js';
import { Pool } from 'pg';
import { requestContext } from '../src/common/request-context.js';
import { OutboxEventBus } from '../src/shared/infrastructure/outbox/outbox-event-bus.js';
import { OutboxRelayWorker } from '../src/shared/infrastructure/outbox/outbox-relay.worker.js';
import { configureApp } from '../src/common/configure-app.js';
import { useHttpFlow } from './helpers/http-flow.js';
import { SagaJobState } from '../src/modules/fulfillment-saga/application/saga-job-state.js';
import { OrderState } from '../src/modules/fulfillment-saga/domain/order-state-machine.js';
import { WalletPaymentHoldState } from '../src/modules/ledger/domain/wallet-payment-hold-state.js';
import type { LedgerPostingAdapter } from '../src/modules/fulfillment-saga/infrastructure/ledger-posting.adapter.js';
import { USER_ROLE } from '../src/shared/infrastructure/tenant/user-role.js';
import type { IdempotencyStore } from '../src/shared/infrastructure/idempotency/idempotency-store.js';
import { describeWithTestDatabase, testDatabaseUrl } from './helpers/test-database.js';
import {
  ApprovalAuditAction,
  ApprovalDecision,
  WorkflowState,
  WORKFLOW_DRAFT_STATE,
} from '../src/modules/approval-workflow/domain/workflow-instance.js';

const testJwtSecret = 'order-flow-e2e-secret-with-more-than-32-bytes';
const tenantId = `order-flow-${randomUUID()}`;
const testUserId = randomUUID();
const tenantToken = createTenantToken(testJwtSecret, tenantId, testUserId);
const otherUserId = randomUUID();
const superAdminId = randomUUID();
const approverId = randomUUID();
const otherTenantId = `${tenantId}-other`;

describeWithTestDatabase('order wallet and inventory flow (e2e)', () => {
  let app: INestApplication<App>;
  const createHttpFlow = useHttpFlow();
  let http: ReturnType<typeof createHttpFlow>;
  let adminPool: Pool;
  let migrationPool: Pool;
  let schema: string;
  let worker: { runOnce(): Promise<void> };
  let idempotency: IdempotencyStore;
  let ledgerPosting: LedgerPostingAdapter;
  let previousAuditId: string;
  let expectedAuditActions: ApprovalAuditAction[];

  beforeAll(async () => {
    process.env.AUTH_JWT_SECRET = testJwtSecret;
    process.env.SAGA_MAX_ATTEMPTS = '1';
    process.env.APPROVAL_RULES_JSON = JSON.stringify([
      { id: 'manual-review', type: 'metadata-flag', parameters: { flag: 'manualReview' } },
      { id: 'finance-review', type: 'metadata-flag', parameters: { flag: 'financeReview' } },
    ]);

    schema = `order_flow_${randomUUID().replaceAll('-', '')}`;
    adminPool = new Pool({ connectionString: testDatabaseUrl });
    await adminPool.query(`CREATE SCHEMA ${schema}`);
    const scopedUrl = new URL(testDatabaseUrl!);
    scopedUrl.searchParams.set('options', `-c search_path=${schema}`);
    migrationPool = new Pool({ connectionString: scopedUrl.toString() });
    for (const migration of readdirSync(join(process.cwd(), 'src/shared/infrastructure/database/migrations'))
      .filter((file) => file.endsWith('.sql')).sort()) {
      await migrationPool.query(readFileSync(join(process.cwd(), 'src/shared/infrastructure/database/migrations', migration), 'utf8'));
    }
    await migrationPool.query('INSERT INTO auth_users (id, username, password_hash, role) VALUES ($1, $2, $3, NULL)', [testUserId, 'order-flow-user@example.test', 'unused']);
    await migrationPool.query('INSERT INTO auth_user_tenants (user_id, tenant_id, role) VALUES ($1, $2, $3)', [testUserId, tenantId, USER_ROLE.FINANCE_MANAGER]);

    // AppModule reads the database connection string when its database module loads.
    process.env.DATABASE_URL = scopedUrl.toString();
    const [{ AppModule }, { AuthUserRepository }, { FulfillmentSagaWorker }, { IdempotencyStore }, { LedgerPostingAdapter }] = await Promise.all([
      import('../src/app.module.js'),
      import('../src/shared/infrastructure/tenant/auth-user.repository.js'),
      import('../src/modules/fulfillment-saga/infrastructure/fulfillment-saga.worker.js'),
      import('../src/shared/infrastructure/idempotency/idempotency-store.js'),
      import('../src/modules/fulfillment-saga/infrastructure/ledger-posting.adapter.js'),
    ]);
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthUserRepository)
      .useValue({ findById: async (id: string) => id === superAdminId ? {
        id, username: id, passwordHash: '', role: USER_ROLE.SUPER_ADMIN, tenantRoles: [], active: true,
      } : id === approverId ? {
        id, username: id, passwordHash: '', role: null, active: true,
        tenantRoles: [tenantId, otherTenantId].map((tenantId) => ({ tenantId, role: USER_ROLE.APPROVER })),
      } : (id === testUserId || id === otherUserId) ? {
        id, username: id, passwordHash: '', role: null,
        tenantRoles: [{ tenantId, role: USER_ROLE.FINANCE_MANAGER }], active: true,
      } : undefined })
      .compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    const sagaWorker = app.get(FulfillmentSagaWorker);
    // Drive the real worker explicitly so asynchronous polling cannot skip a checkpoint.
    const startPolling = vi.spyOn(sagaWorker, 'onModuleInit').mockImplementation(() => undefined);
    const startRelay = vi.spyOn(app.get(OutboxRelayWorker), 'onModuleInit').mockImplementation(() => undefined);
    try {
      await app.init();
    } finally {
      startPolling.mockRestore();
      startRelay.mockRestore();
    }
    worker = sagaWorker;
    idempotency = app.get(IdempotencyStore);
    ledgerPosting = app.get(LedgerPostingAdapter);
  }, 30_000);

  beforeEach(async () => {
    http = createHttpFlow(app.getHttpServer());
    await migrationPool.query('DELETE FROM quota_rate_windows WHERE bucket = $1', [`tenant:${tenantId}`]);
    const { rows } = await migrationPool.query<{ id: string }>(
      'SELECT COALESCE(MAX(id), 0) AS id FROM approval_audit_entries',
    );
    previousAuditId = rows[0].id;
    expectedAuditActions = [];
  });

  afterEach(async () => {
    const { rows } = await migrationPool.query<{ action: ApprovalAuditAction }>(
      'SELECT action FROM approval_audit_entries WHERE id > $1 ORDER BY id',
      [previousAuditId],
    );
    expect(rows.map(({ action }) => action)).toEqual(expectedAuditActions);
  });

  afterAll(async () => {
    await app?.close();
    delete process.env.APPROVAL_RULES_JSON;
    await migrationPool?.end();
    if (schema) await adminPool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await adminPool?.end();
  });

  it('audits sequential approvals and enqueues exactly one saga at the final decision', async () => {
    expectedAuditActions = [ApprovalAuditAction.START, ApprovalAuditAction.APPROVE, ApprovalAuditAction.APPROVE];
    const walletId = await createWallet();
    const itemId = `sku-${randomUUID()}`;
    await fundWallet(walletId, '2000');
    await createItem(itemId, 3);
    const input = { ...orderBody(itemId, walletId, 2, '500'), metadata: { manualReview: true, financeReview: true } };
    const created = await http('post', '/orders').set(authHeaders())
      .set('Idempotency-Key', randomUUID()).send(input).expect(202);
    const orderId = created.body.id as string;
    expect(created.body).toMatchObject({ state: OrderState.PENDING_APPROVAL, sagaId: null });
    await expectPaymentHold(orderId, WalletPaymentHoldState.AUTHORIZED, '500');
    await expectInventory(itemId, { availableQty: 3, reservedQty: 0 });
    const jobs = () => migrationPool.query('SELECT saga_id, correlation_id FROM fulfillment_saga_jobs WHERE order_id = $1', [orderId]);
    expect((await jobs()).rowCount).toBe(0);

    const url = `/approvals/${orderId}`;
    const headers = authHeaders(createTenantToken(testJwtSecret, tenantId, approverId));
    const startEntry = {
      actorId: testUserId,
      action: ApprovalAuditAction.START,
      fromState: WORKFLOW_DRAFT_STATE,
      toState: WorkflowState.PENDING_APPROVAL,
      step: null,
      reason: 'Order matched approval rules',
      timestamp: expect.any(String),
    };
    await http('get', url).expect(401);
    await http('get', url).set(authHeaders()).expect(403);
    await http('get', url).set({ ...headers, 'X-Tenant-Id': otherTenantId }).expect(404);
    await http('get', url).set(headers).expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ currentStep: 1, steps: [
        { number: 1, ruleId: 'manual-review' }, { number: 2, ruleId: 'finance-review' },
      ] });
      expect(body.audit).toEqual([startEntry]);
    });
    const approve = (step: number, key = randomUUID() as string, correlationId = randomUUID() as string) =>
      createHttpFlow(app.getHttpServer(), correlationId)('post', `${url}/decisions`)
      .set(headers).set('Idempotency-Key', key).send({ step, decision: ApprovalDecision.APPROVE, reason: 'Policy requirements met' });
    await http('post', `${url}/decisions`).set(headers)
      .set('Idempotency-Key', randomUUID()).send({ decision: ApprovalDecision.APPROVE }).expect(400);
    await approve(2).expect(409);
    const firstKey = randomUUID();
    const first = await approve(1, firstKey).expect(200);
    expect(first.body).toMatchObject({ state: WorkflowState.PENDING_APPROVAL, currentStep: 2, sagaId: null });
    await approve(1, firstKey).expect(200, first.body);
    await approve(2, firstKey).expect(409);
    expect((await jobs()).rowCount).toBe(0);

    const finalKey = randomUUID();
    const complete = vi.spyOn(idempotency, 'complete')
      .mockRejectedValueOnce(new Error('Approval response persistence failed'));
    try {
      await approve(2, finalKey).expect(500);
    } finally {
      complete.mockRestore();
    }
    expect((await jobs()).rowCount).toBe(0);
    await expectPaymentHold(orderId, WalletPaymentHoldState.AUTHORIZED, '500');
    await http('get', url).set(headers).expect(200).expect(({ body }) => {
      expect(body).toMatchObject({ state: WorkflowState.PENDING_APPROVAL, currentStep: 2 });
      expect(body.audit).toHaveLength(2);
    });

    const results = await Promise.all([approve(2, finalKey), approve(2)]);
    expect(results.map((response) => response.status).sort((left, right) => left - right)).toEqual([200, 409]);
    const winner = results.find((response) => response.status === 200)!;
    expect((await jobs()).rows).toEqual([{
      saga_id: winner.body.sagaId,
      correlation_id: winner.headers['x-correlation-id'],
    }]);
    expect(winner.headers['x-correlation-id']).not.toBe(created.headers['x-correlation-id']);
    const { rows: auditRows } = await migrationPool.query<{ occurred_at: Date }>(
      'SELECT occurred_at FROM approval_audit_entries WHERE order_id = $1 ORDER BY id',
      [orderId],
    );
    expect(auditRows).toHaveLength(3);
    const [started, firstApproval, finalApproval] = auditRows.map(
      ({ occurred_at }) => occurred_at.toISOString(),
    );
    const approvalEntry = {
      actorId: approverId,
      action: ApprovalAuditAction.APPROVE,
      fromState: WorkflowState.PENDING_APPROVAL,
      reason: 'Policy requirements met',
    };
    await http('get', url).set(headers).expect(200).expect(({ body }) => {
      expect(body.audit).toEqual([
        { ...startEntry, timestamp: started },
        { ...approvalEntry, step: 1, toState: WorkflowState.PENDING_APPROVAL, timestamp: firstApproval },
        { ...approvalEntry, step: 2, toState: WorkflowState.APPROVED, timestamp: finalApproval },
      ]);
    });
    await expectOrderState(orderId, OrderState.CONFIRMED);
    await expectPaymentHold(orderId, WalletPaymentHoldState.POSTED, '500', input.payment.id);
  });

  it('rejects an order, releases its hold and protects the audit rows from mutation', async () => {
    expectedAuditActions = [ApprovalAuditAction.START, ApprovalAuditAction.REJECT];
    const walletId = await createWallet();
    const itemId = `sku-${randomUUID()}`;
    await fundWallet(walletId, '1000');
    await createItem(itemId, 3);
    const input = { ...orderBody(itemId, walletId, 2, '500'), metadata: { manualReview: true } };
    const created = await http('post', '/orders').set(authHeaders())
      .set('Idempotency-Key', randomUUID()).send(input).expect(202);
    const orderId = created.body.id as string;
    const headers = authHeaders(createTenantToken(testJwtSecret, tenantId, approverId));
    await http('post', `/approvals/${orderId}/decisions`).set(headers)
      .set('Idempotency-Key', randomUUID()).send({ step: 1, decision: ApprovalDecision.REJECT, reason: 'Policy exception denied' })
      .expect(200).expect(({ body }) => expect(body).toMatchObject({ state: WorkflowState.REJECTED, currentStep: null }));
    await expectOrderState(orderId, OrderState.REJECTED);
    await expectPaymentHold(orderId, WalletPaymentHoldState.RELEASED, '500');
    await expectWalletBalance(walletId, '1000');
    await expectNoJournalEntry(input.payment.id);
    expect((await migrationPool.query('SELECT 1 FROM fulfillment_saga_jobs WHERE order_id = $1', [orderId])).rowCount).toBe(0);
    for (const sql of [
      'UPDATE approval_audit_entries SET reason = reason',
      'DELETE FROM approval_audit_entries',
      'TRUNCATE approval_audit_entries',
    ]) await expect(migrationPool.query(sql)).rejects.toThrow('Approval audit entries are append-only');
    await http('get', `/approvals/${orderId}`).set(headers).expect(200).expect(({ body }) => {
      expect(body.audit).toHaveLength(2);
      expect(body.audit[1]).toEqual({
        actorId: approverId,
        action: ApprovalAuditAction.REJECT,
        fromState: WorkflowState.PENDING_APPROVAL,
        toState: WorkflowState.REJECTED,
        step: 1,
        reason: 'Policy exception denied',
        timestamp: expect.any(String),
      });
    });
  });

  it('rejects an order with insufficient available funds before inventory reservation', async () => {
    const walletId = await createWallet();
    const itemId = `sku-${randomUUID()}`;
    await createItem(itemId, 4);

    const body = {
      ...orderBody(itemId, walletId, 2, '1000'),
      metadata: { manualReview: true },
    };
    await http('post', '/orders').set(authHeaders()).set('Idempotency-Key', randomUUID())
      .send(body).expect(409)
      .expect(({ body }) => expect(body.code).toBe('INSUFFICIENT_WALLET_BALANCE'));
    const orders = await migrationPool.query("SELECT id FROM fulfillment_orders WHERE payload->'payment'->>'id' = $1", [body.payment.id]);
    expect(orders.rows).toEqual([]);
    await expectNoJournalEntry(body.payment.id);
    await expectInventory(itemId, { availableQty: 4, reservedQty: 0 });
    await expectWalletBalance(walletId, '0');
  });

  it('keeps an authorization during a retry and releases it after terminal inventory failure', async () => {
    const walletId = await createWallet();
    const itemId = `sku-${randomUUID()}`;
    await fundWallet(walletId, '2000');
    await createItem(itemId, 1);

    const order = await createOrder(itemId, walletId, 2, '500');
    await expectPaymentHold(order.id, WalletPaymentHoldState.AUTHORIZED, '500');
    await expectWalletBalance(walletId, '2000', '1500', '500');

    vi.stubEnv('SAGA_MAX_ATTEMPTS', '2');
    try {
      await worker.runOnce();
      await expectPaymentHold(order.id, WalletPaymentHoldState.AUTHORIZED, '500');
      await expectWalletBalance(walletId, '2000', '1500', '500');
      const retry = await migrationPool.query(
        "UPDATE fulfillment_saga_jobs SET available_at = now() WHERE order_id = $1 RETURNING state, attempts", [order.id],
      );
      expect(retry.rows).toEqual([{ state: SagaJobState.PENDING, attempts: 1 }]);
      await worker.runOnce();
    } finally {
      vi.unstubAllEnvs();
    }

    await expectOrderState(order.id, OrderState.FAILED);
    await expectPaymentHold(order.id, WalletPaymentHoldState.RELEASED, '500');
    await expectNoJournalEntry(order.paymentId);
    await expectInventory(itemId, { availableQty: 1, reservedQty: 0 });
    await expectWalletBalance(walletId, '2000');
  });

  it('captures an authorization once and restores the posted balance through a journal reversal', async () => {
    const walletId = await createWallet();
    const itemId = `sku-${randomUUID()}`;
    await fundWallet(walletId, '2000');
    await createItem(itemId, 3);

    const order = await createOrder(itemId, walletId, 2, '500');
    await expectPaymentHold(order.id, WalletPaymentHoldState.AUTHORIZED, '500');
    await expectNoJournalEntry(order.paymentId);
    await expectWalletBalance(walletId, '2000', '1500', '500');
    await worker.runOnce();

    await expectOrderState(order.id, OrderState.CONFIRMED);
    await expectPaymentHold(order.id, WalletPaymentHoldState.POSTED, '500', order.paymentId);
    await expectInventory(itemId, { availableQty: 1, reservedQty: 2 });
    await expectWalletBalance(walletId, '1500');

    const readHistory = () => http('get', '/ledger/entries').set(authHeaders()).expect(200);
    const { body: originalHistory } = await readHistory();
    const original = originalHistory.items.find(({ id }: { id: string }) => id === order.paymentId);
    expect(original?.lines).toHaveLength(2);
    const reversalEntryId = `${order.paymentId}-reversal`;
    const reverse = () => http('post', `/ledger/entries/${order.paymentId}/reversals`)
      .set(authHeaders()).set('Idempotency-Key', reversalEntryId).send({ reversalEntryId });
    const reversal = await reverse().expect(201).expect(({ body }) => {
      expect(body).toMatchObject({ id: reversalEntryId, reversalOfEntryId: order.paymentId });
    });
    await reverse().expect(201, reversal.body);
    for (const sql of [
      'UPDATE journal_entries SET description = description WHERE entry_id = $1',
      'DELETE FROM journal_entries WHERE entry_id = $1',
      'UPDATE journal_entry_lines SET memo = memo WHERE entry_id = $1',
      'DELETE FROM journal_entry_lines WHERE entry_id = $1',
    ]) {
      await expect(migrationPool.query(sql, [order.paymentId])).rejects.toThrow(
        'posted ledger records are append-only',
      );
    }
    const { body: history } = await readHistory();
    expect(history.items.filter(({ id }: { id: string }) => id === order.paymentId)).toEqual([original]);
    expect(history.items.filter(({ id }: { id: string }) => id === reversalEntryId)).toEqual([reversal.body]);
    expect(reversal.body.lines).toEqual(original.lines.map(({ side, ...line }: { side: 'DEBIT' | 'CREDIT' }) => ({
      ...line,
      side: side === 'DEBIT' ? 'CREDIT' : 'DEBIT',
    })));
    await expectPaymentHold(order.id, WalletPaymentHoldState.POSTED, '500', order.paymentId);
    await expectWalletBalance(walletId, '2000');
  });

  it('admits only one competing order, then releases its hold on cancellation', async () => {
    const walletId = await createWallet();
    const itemId = `sku-${randomUUID()}`;
    await fundWallet(walletId, '1000');
    await createItem(itemId, 3);
    const submit = () => http('post', '/orders').set(authHeaders())
      .set('Idempotency-Key', randomUUID()).send(orderBody(itemId, walletId, 1, '700'));
    const results = await Promise.all([submit(), submit()]);
    expect(results.map((result) => result.status).sort((left, right) => left - right)).toEqual([202, 409]);
    const accepted = results.find((result) => result.status === 202)!;
    expect(results.find((result) => result.status === 409)?.body.code).toBe('INSUFFICIENT_WALLET_BALANCE');
    await expectPaymentHold(accepted.body.id, WalletPaymentHoldState.AUTHORIZED, '700');
    await expectWalletBalance(walletId, '1000', '300', '700');
    const cancelKey = randomUUID();
    const cancel = () => http('post', `/orders/${accepted.body.id}/cancel`)
      .set(authHeaders()).set('Idempotency-Key', cancelKey);
    const cancelled = { id: accepted.body.id, state: OrderState.CANCELLED };
    await cancel().expect(200, cancelled);
    await cancel().expect(200, cancelled);
    await expectOrderState(accepted.body.id, OrderState.CANCELLED);
    await expectPaymentHold(accepted.body.id, WalletPaymentHoldState.RELEASED, '700');
    await expectInventory(itemId, { availableQty: 3, reservedQty: 0 });
    await expectWalletBalance(walletId, '1000');
  });

  it('recovers a lost capture response after the posting idempotency record expires', async () => {
    const walletId = await createWallet();
    const itemId = `sku-${randomUUID()}`;
    await fundWallet(walletId, '2000');
    await createItem(itemId, 3);
    const correlationId = 'e2e-lost-settlement-response';
    const order = await createOrder(itemId, walletId, 2, '500', correlationId);
    const sagaRows = await migrationPool.query('SELECT correlation_id FROM fulfillment_saga_jobs WHERE saga_id = $1', [order.sagaId]);
    expect(sagaRows.rows).toEqual([{ correlation_id: correlationId }]);
    const logs = vi.spyOn(console, 'log');
    const warnings = vi.spyOn(console, 'warn');
    const postPayment = ledgerPosting.postWalletPayment.bind(ledgerPosting);
    const responseLost = vi.spyOn(ledgerPosting, 'postWalletPayment').mockImplementationOnce(async (...args) => {
      await postPayment(...args);
      throw new Error('Payment response lost after commit');
    });

    vi.stubEnv('SAGA_MAX_ATTEMPTS', '2');
    try {
      await worker.runOnce();
      await expectPaymentHold(order.id, WalletPaymentHoldState.POSTED, '500', order.paymentId);
      await expectWalletBalance(walletId, '1500');

      const expired = await migrationPool.query(
        "UPDATE idempotency_keys SET expires_at = now() WHERE scope = $1 AND key = $2 AND state = 'COMPLETED'",
        [`ledger:post:tenant:${tenantId}`, order.sagaId],
      );
      expect(expired.rowCount).toBe(1);
      await migrationPool.query('UPDATE fulfillment_saga_jobs SET available_at = now() WHERE order_id = $1', [order.id]);

      await expectOrderState(order.id, OrderState.CONFIRMED);
      await expectPaymentHold(order.id, WalletPaymentHoldState.POSTED, '500', order.paymentId);
      await expectWalletBalance(walletId, '1500');
      await expectInventory(itemId, { availableQty: 1, reservedQty: 2 });
      const entries = await migrationPool.query('SELECT count(*)::int AS count FROM journal_entries WHERE entry_id = $1', [order.paymentId]);
      expect(entries.rows).toEqual([{ count: 1 }]);
      const events = await migrationPool.query(
        'SELECT event_id, correlation_id FROM outbox_events WHERE aggregate_id = $1 AND event_name = $2',
        [order.id, 'FulfillmentSagaCOMPLETED'],
      );
      expect(events.rows).toEqual([{ event_id: expect.any(String), correlation_id: correlationId }]);
      const eventId = events.rows[0].event_id;
      const deliver = vi.fn(async (event: { eventId: string }) => {
        if (event.eventId === eventId) {
          expect(requestContext.getStore()?.correlationId).toBe(correlationId);
        }
      });
      const unsubscribe = app.get(OutboxEventBus).subscribe('FulfillmentSagaCOMPLETED', deliver);
      try {
        await app.get(OutboxRelayWorker).runOnce();
        expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ eventId, correlationId }));
      } finally {
        unsubscribe();
      }
      const readLogs = (calls: unknown[][]) => calls
        .map(([line]) => typeof line === 'string' && line.startsWith('{"timestamp":') ? JSON.parse(line) : undefined)
        .filter((entry) => entry?.correlationId === correlationId);
      expect(readLogs(warnings.mock.calls)).toEqual(expect.arrayContaining([
        expect.objectContaining({ details: [expect.objectContaining({ action: 'settle-ledger-payment', outcome: 'failed', attempt: 1, durationMs: expect.any(Number) })] }),
        expect.objectContaining({ details: [expect.objectContaining({ action: 'retry-saga', outcome: 'scheduled', attempt: 1 })] }),
      ]));
      expect(readLogs(logs.mock.calls)).toEqual(expect.arrayContaining([
        expect.objectContaining({ details: [expect.objectContaining({ action: 'compensate', step: 'reserve-inventory', outcome: 'success', attempt: 1 })] }),
        expect.objectContaining({ details: [expect.objectContaining({ action: 'claim-saga', attempt: 2 })] }),
        expect.objectContaining({ details: [expect.objectContaining({ action: 'reserve-inventory', outcome: 'success', attempt: 2 })] }),
        expect.objectContaining({ details: [expect.objectContaining({ action: 'settle-ledger-payment', outcome: 'success', attempt: 2, ledgerEntryId: order.paymentId })] }),
        expect.objectContaining({ details: [expect.objectContaining({ action: 'publish-outbox', outcome: 'published', eventId })] }),
      ]));
    } finally {
      responseLost.mockRestore();
      logs.mockRestore();
      warnings.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('rejects an order from a same-tenant non-owner and ignores a supplied actor ID', async () => {
    const walletId = await createWallet();
    const itemId = `sku-${randomUUID()}`;
    await createItem(itemId, 3);
    await fundWallet(walletId, '2000');

    await http('post', '/orders')
      .set(authHeaders(createTenantToken(testJwtSecret, tenantId, otherUserId)))
      .set('Idempotency-Key', randomUUID())
      .send({ ...orderBody(itemId, walletId, 2, '500'), actorUserId: testUserId }).expect(404);

    const orders = await migrationPool.query('SELECT id FROM fulfillment_orders WHERE payload->>\'inventoryItemId\' = $1', [itemId]);
    expect(orders.rowCount).toBe(0);
    await expectInventory(itemId, { availableQty: 3, reservedQty: 0 });
    await expectWalletBalance(walletId, '2000');
  });

  it('rolls back order creation when idempotency completion fails and accepts one retry', async () => {
    const walletId = await createWallet();
    const itemId = `sku-${randomUUID()}`;
    await createItem(itemId, 3);
    await fundWallet(walletId, '2000');
    const body = orderBody(itemId, walletId, 2, '500');
    const key = randomUUID();
    const submit = () => http('post', '/orders')
      .set(authHeaders()).set('Idempotency-Key', key).send(body);
    const complete = vi.spyOn(idempotency, 'complete').mockRejectedValueOnce(new Error('completion failed'));
    const persistedOrders = () => migrationPool.query(
      "SELECT id FROM fulfillment_orders WHERE payload->>'inventoryItemId' = $1", [itemId],
    );
    const persistedJobs = () => migrationPool.query(
      "SELECT order_id FROM fulfillment_saga_jobs WHERE payload->>'inventoryItemId' = $1", [itemId],
    );
    try {
      await submit().expect(500);
      expect((await persistedOrders()).rows).toEqual([]);
      expect((await persistedJobs()).rows).toEqual([]);
      await expectWalletBalance(walletId, '2000');

      const accepted = await submit().expect(202);
      const replay = await submit().expect(202);
      expect(replay.body).toEqual(accepted.body);
      expect((await persistedOrders()).rows).toEqual([{ id: accepted.body.id }]);
      expect((await persistedJobs()).rows).toEqual([{ order_id: accepted.body.id }]);
      await expectPaymentHold(accepted.body.id, WalletPaymentHoldState.AUTHORIZED, '500');
      await expectWalletBalance(walletId, '2000', '1500', '500');
      await expectOrderState(accepted.body.id, OrderState.CONFIRMED);
      await expectWalletBalance(walletId, '1500');
    } finally {
      complete.mockRestore();
    }
  });

  it('leaves wallet funds intact if ownership ends before settlement', async () => {
    const walletId = await createWallet();
    const itemId = `sku-${randomUUID()}`;
    await createItem(itemId, 3);
    await fundWallet(walletId, '2000');
    const order = await createOrder(itemId, walletId, 2, '500');
    await migrationPool.query('DELETE FROM wallet_owners WHERE wallet_id = $1 AND user_id = $2', [walletId, testUserId]);

    await expectOrderState(order.id, OrderState.FAILED);
    await expectPaymentHold(order.id, WalletPaymentHoldState.RELEASED, '500');
    await expectNoJournalEntry(order.paymentId);
    await expectInventory(itemId, { availableQty: 3, reservedQty: 0 });
    await expectWalletBalance(walletId, '2000');
  });

  it('applies plan limits and preserves order replays after monthly exhaustion', async () => {
    const platformHeaders = { Authorization: `Bearer ${createTenantToken(testJwtSecret, tenantId, superAdminId)}` };
    const adminPath = `/admin/tenants/${tenantId}/plan`;
    const newTenant = `tenant-${randomUUID()}`;
    await http('post', '/admin/tenants').send({ id: newTenant }).expect(401);
    await http('post', '/admin/tenants').set(platformHeaders).send({ id: newTenant })
      .expect(201, { id: newTenant, plan: 'STARTER' });
    await http('post', '/admin/tenants').set(platformHeaders).send({ id: newTenant }).expect(409);
    await http('patch', adminPath).set(authHeaders()).send({ plan: 'GROWTH' }).expect(403);
    await http('patch', adminPath).set(platformHeaders).send({ plan: 'UNKNOWN' }).expect(400);
    await http('patch', '/admin/tenants/absent/plan').set(platformHeaders).send({ plan: 'GROWTH' }).expect(404);

    const walletId = await createWallet();
    const itemId = `sku-${randomUUID()}`;
    await createItem(itemId, 3);
    const body = orderBody(itemId, walletId, 1, '500');
    await fundWallet(walletId, '2000');
    const submit = (key: string, order = body) => http('post', '/orders')
      .set(authHeaders()).set('Idempotency-Key', key).send(order);
    await submit(randomUUID(), orderBody(itemId, walletId, 1, '1000001')).expect(422)
      .expect(({ body }) => expect(body.code).toBe('ORDER_AMOUNT_EXCEEDED'));

    await migrationPool.query(`INSERT INTO tenant_monthly_order_usage (tenant_id, period, used)
      VALUES ($1, date_trunc('month', now() AT TIME ZONE 'UTC')::date, 99)
      ON CONFLICT (tenant_id, period) DO UPDATE SET used = EXCLUDED.used`, [tenantId]);
    const key = randomUUID();
    const accepted = await submit(key).expect(202);
    await submit(randomUUID()).expect(422)
      .expect(({ body }) => expect(body.code).toBe('MONTHLY_ORDER_QUOTA_EXCEEDED'));
    await submit(key).expect(202, accepted.body);
    await http('patch', adminPath).set(platformHeaders).send({ plan: 'GROWTH' })
      .expect(200, { id: tenantId, plan: 'GROWTH' });
    await submit(randomUUID()).expect(202);

    // Preload the current window so this assertion is independent of suite traffic.
    await migrationPool.query(`INSERT INTO quota_rate_windows (bucket, minute, used)
      VALUES ($1, floor(extract(epoch FROM now()) / 60), 300)
      ON CONFLICT (bucket) DO UPDATE SET minute = EXCLUDED.minute, used = EXCLUDED.used`, [`tenant:${tenantId}`]);
    await http('get', `/ledger/wallets/${walletId}/balance`).set(authHeaders())
      .expect(429).expect('Retry-After', /^\d+$/)
      .expect(({ body }) => expect(body.code).toBe('RATE_LIMIT_EXCEEDED'));
  });

  function authHeaders(token = tenantToken) {
    return { Authorization: `Bearer ${token}`, 'X-Tenant-Id': tenantId };
  }

  async function createWallet(): Promise<string> {
    const response = await http('post', '/ledger/wallets').set(authHeaders()).set('Idempotency-Key', `create-${randomUUID()}`)
      .send({ name: 'Order flow wallet' }).expect(201);
    return response.body.walletId as string;
  }

  async function fundWallet(walletId: string, amount: string): Promise<void> {
    const wallet = await migrationPool.query<{ ledger_account_id: string }>(
      'SELECT ledger_account_id FROM wallets WHERE wallet_id = $1 AND tenant_id = $2', [walletId, tenantId],
    );
    const clearing = await migrationPool.query<{ account_id: string }>(
      "SELECT account_id FROM ledger_accounts WHERE account_scope = 'PLATFORM' AND system_key = 'ORDER_CLEARING'",
    );
    await http('post', '/ledger/entries').set(authHeaders()).set('Idempotency-Key', `fund-${walletId}`)
      .send({
        id: `fund-${walletId}`, description: 'Test wallet funding',
        lines: [
          { accountId: wallet.rows[0]!.ledger_account_id, side: 'DEBIT', amount: { minorUnits: amount, currency: 'USD' } },
          { accountId: clearing.rows[0]!.account_id, side: 'CREDIT', amount: { minorUnits: amount, currency: 'USD' } },
        ],
      }).expect(201);
  }

  async function createItem(itemId: string, totalQty: number): Promise<void> {
    await http('post', '/inventory/items').set(authHeaders()).send({ id: itemId, totalQty }).expect(201);
  }

  async function createOrder(itemId: string, walletId: string, quantity: number, amount: string, correlationId?: string): Promise<{ id: string; sagaId: string; paymentId: string }> {
    const body = orderBody(itemId, walletId, quantity, amount);
    const submit = correlationId ? createHttpFlow(app.getHttpServer(), correlationId) : http;
    const response = await submit('post', '/orders').set(authHeaders()).set('Idempotency-Key', `order-${randomUUID()}`)
      .send(body).expect(202);
    return { id: response.body.id as string, sagaId: response.body.sagaId as string, paymentId: body.payment.id };
  }

  function orderBody(itemId: string, walletId: string, quantity: number, amount: string) {
    return {
      inventoryItemId: itemId, quantity,
      payment: {
        id: `payment-${randomUUID()}`, description: 'Order payment', walletId,
        amount: { minorUnits: amount, currency: 'USD' },
      },
    };
  }

  async function expectOrderState(orderId: string, state: OrderState): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await worker.runOnce();
      const response = await http('get', `/orders/${orderId}`).set(authHeaders()).expect(200);
      if (response.body.state === state) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Order ${orderId} did not reach ${state}`);
  }

  async function expectInventory(itemId: string, expected: { availableQty: number; reservedQty: number }): Promise<void> {
    await http('get', `/inventory/items/${itemId}`).set(authHeaders()).expect(200).expect(({ body }) => expect(body).toMatchObject(expected));
  }

  async function expectPaymentHold(orderId: string, state: WalletPaymentHoldState, amount: string, journalEntryId: string | null = null): Promise<void> {
    const result = await migrationPool.query(
      'SELECT state, amount_minor_units::text, currency, journal_entry_id FROM wallet_payment_holds WHERE order_id = $1', [orderId],
    );
    expect(result.rows).toEqual([{ state, amount_minor_units: amount, currency: 'USD', journal_entry_id: journalEntryId }]);
  }

  async function expectNoJournalEntry(entryId: string): Promise<void> {
    const result = await migrationPool.query('SELECT entry_id FROM journal_entries WHERE entry_id = $1', [entryId]);
    expect(result.rows).toEqual([]);
  }

  async function expectWalletBalance(walletId: string, balanceMinorUnits: string, availableMinorUnits = balanceMinorUnits, pendingOutgoingMinorUnits = '0'): Promise<void> {
    await http('get', `/ledger/wallets/${walletId}/balance`).set(authHeaders()).expect(200).expect(({ body }) => {
      expect(body).toMatchObject([{ balanceMinorUnits, postedMinorUnits: balanceMinorUnits, availableMinorUnits, pendingOutgoingMinorUnits }]);
      if (balanceMinorUnits !== '0') expect(body).toMatchObject([{ currency: 'USD' }]);
    });
  }
});
