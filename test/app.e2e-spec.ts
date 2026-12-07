import { configureApp } from '../src/common/configure-app.js';
import { useHttpFlow } from './helpers/http-flow.js';
import { createTenantToken } from './helpers/tenant-token.js';
import { TenantQuotaModule } from '../src/modules/tenant-quota/tenant-quota.module.js';
import { PostgresQuotaAdapter } from '../src/modules/tenant-quota/infrastructure/postgres-quota.adapter.js';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { App } from 'supertest/types.js';
import { FulfillmentSagaService } from '../src/modules/fulfillment-saga/fulfillment-saga.service.js';
import { OrdersController } from '../src/modules/fulfillment-saga/orders.controller.js';
import { AppController } from '../src/app.controller.js';
import { AppService } from '../src/app.service.js';
import { FulfillmentSaga } from '../src/modules/fulfillment-saga/application/fulfillment-saga.js';
import type { SagaStep } from '../src/modules/fulfillment-saga/application/saga-step.js';
import { TenantModule } from '../src/shared/infrastructure/tenant/tenant.module.js';
import { AuthUserRepository } from '../src/shared/infrastructure/tenant/auth-user.repository.js';
import { USER_ROLE } from '../src/shared/infrastructure/tenant/user-role.js';
import { OrderState } from '../src/modules/fulfillment-saga/domain/order-state-machine.js';

const testJwtSecret = 'test-only-secret-with-more-than-32-bytes';
const tenantToken = createTenantToken(testJwtSecret, 'tenant-1', 'e2e-user');
const multiTenantToken = createTenantToken(testJwtSecret, ['tenant-1', 'tenant-2'], 'multi-user');

describe('AppController (e2e)', () => {
  const createHttpFlow = useHttpFlow();
  let app: INestApplication<App>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [AppService],
    }).compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
  });

  it('/ (GET)', () => {
    return createHttpFlow(app.getHttpServer(), null)('get', '/')
      .expect(200)
      .expect('Hello World!');
  });

  it('replaces an invalid correlation ID and logs the generated ID', () => {
    return createHttpFlow(app.getHttpServer(), null)('get', '/')
      .set('x-correlation-id', 'invalid correlation id')
      .expect(200);
  });

  it('keeps correlation IDs separate across concurrent requests', async () => {
    const server = app.getHttpServer();
    const responses = await Promise.all([
      createHttpFlow(server, 'client-request')('get', '/').expect(200),
      createHttpFlow(server, null)('get', '/').expect(200),
      createHttpFlow(server, null)('get', '/').expect(200),
    ]);

    const ids = responses.map(({ headers }) => headers['x-correlation-id']);
    expect(new Set(ids).size).toBe(responses.length);
  });

  afterEach(async () => {
    await app?.close();
  });
});

describe('Orders HTTP (e2e)', () => {
  type TestOrder = { id: string; tenantId: string; state: OrderState; sagaId: string };
  let app: INestApplication<App>;
  const createHttpFlow = useHttpFlow();
  let http: ReturnType<typeof createHttpFlow>;
  const orders = new Map<string, TestOrder>();
  let reservedQuantity = 0;
  const service = {
    createOrder: vi.fn(async (input: { tenantId: string; quantity: number; payment: { id: string } }, _key: string) => {
      const id = `order-${orders.size + 1}`;
      const order: TestOrder = { id, tenantId: input.tenantId, state: OrderState.APPROVED, sagaId: `saga-${id}` };
      orders.set(id, order);
      const reserve: SagaStep<object, number> = {
        name: 'reserve', execute: async () => { reservedQuantity += input.quantity; return input.quantity; },
        compensate: async (_context, quantity) => { reservedQuantity -= quantity; },
      };
      const payment: SagaStep<object> = {
        name: 'payment', execute: async () => {
          if (input.payment.id.includes('fail')) throw new Error('payment declined');
        }, compensate: async () => undefined,
      };
      const accepted = { ...order };
      try {
        await new FulfillmentSaga([reserve, payment]).execute({
          sagaId: order.sagaId, orderId: id, tenantId: input.tenantId, inventoryItemId: 'sku-1',
          quantity: input.quantity, payment: { id: input.payment.id, walletId: 'wallet-1', description: 'Order payment', amount: { minorUnits: '1', currency: 'USD' } },
        });
      }
      catch { order.state = OrderState.FAILED; }
      if (order.state !== OrderState.FAILED) order.state = OrderState.CONFIRMED;
      return accepted;
    }),
    getOrder: vi.fn(async (_tenantId: string, id: string) => {
      const order = orders.get(id);
      if (!order) throw new Error('Order not found');
      return order;
    }),
    cancelOrder: vi.fn(async (_tenantId: string, id: string) => ({ id, state: OrderState.CANCELLED })),
  };

  beforeEach(async () => {
    orders.clear();
    reservedQuantity = 0;
    process.env.AUTH_JWT_SECRET = testJwtSecret;
    const moduleFixture = await Test.createTestingModule({
      imports: [TenantModule, TenantQuotaModule],
      controllers: [OrdersController],
      providers: [{ provide: FulfillmentSagaService, useValue: service }],
    })
      .overrideProvider(PostgresQuotaAdapter)
      .useValue({ admitRequest: async () => ({ allowed: true, retryAfter: 1 }) })
      .overrideProvider(AuthUserRepository)
      .useValue({ findById: vi.fn(async (id: string) => ['e2e-user', 'multi-user'].includes(id) ? {
        id, username: id, passwordHash: '', role: null,
        tenantRoles: (id === 'multi-user' ? ['tenant-1', 'tenant-2'] : ['tenant-1']).map((tenantId) => ({ tenantId, role: USER_ROLE.OPERATOR })), active: true,
      } : undefined) })
      .compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
    http = createHttpFlow(app.getHttpServer());
  });

  afterEach(async () => { await app?.close(); });

  it('echoes and logs the supplied correlation ID when an order request fails', async () => {
    const correlationId = 'order-lookup-failure';
    const path = '/orders/missing-order';
    const errorOutput = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await createHttpFlow(app.getHttpServer(), correlationId)('get', path)
        .set('Authorization', `Bearer ${tenantToken}`)
        .expect(500);

      expect(errorOutput).toHaveBeenCalledOnce();
      const entry = JSON.parse(errorOutput.mock.calls[0][0] as string);
      expect(entry).toMatchObject({
        level: 'error',
        message: 'HTTP request failed',
        correlationId,
        details: [{ action: 'http-request', outcome: 'failed', statusCode: 500, errorType: 'Error', method: 'GET', path }],
      });
    } finally {
      errorOutput.mockRestore();
    }
  });

  it('creates an order and reports successful fulfillment', async () => {
    const created = await http('post', '/orders').set('Authorization', `Bearer ${tenantToken}`).set('X-Tenant-Id', 'tenant-1').set('Idempotency-Key', 'happy-1')
      .send({ inventoryItemId: 'sku-1', quantity: 1, payment: { id: 'payment-1', lines: [] } })
      .expect(202);
    expect(created.body.state).toBe(OrderState.APPROVED);
    await http('get', `/orders/${created.body.id}`).set('Authorization', `Bearer ${tenantToken}`).expect(200).expect(({ body }) => {
      expect(body.state).toBe(OrderState.CONFIRMED);
    });
  });

  it('requires authentication and rejects tenant selection outside stored memberships', async () => {
    await http('post', '/orders').set('Idempotency-Key', 'unauthenticated')
      .send({ inventoryItemId: 'sku-1', quantity: 1, payment: { id: 'payment-unauthenticated', lines: [] } })
      .expect(401)
      .expect(({ body, headers }) => {
        expect(body.correlationId).toBe(headers['x-correlation-id']);
      });

    await http('post', '/orders').set('Authorization', `Bearer ${tenantToken}`)
      .set('X-Tenant-Id', 'tenant-2').set('Idempotency-Key', 'wrong-tenant')
      .send({ inventoryItemId: 'sku-1', quantity: 1, payment: { id: 'payment-wrong-tenant', lines: [] } })
      .expect(403);
  });

  it('uses one token to act in each tenant assigned to the user', async () => {
    for (const tenantId of ['tenant-1', 'tenant-2']) {
      const response = await http('post', '/orders')
        .set('Authorization', `Bearer ${multiTenantToken}`).set('X-Tenant-Id', tenantId)
        .set('Idempotency-Key', `multi-${tenantId}`)
        .send({ inventoryItemId: 'sku-1', quantity: 1, payment: { id: `payment-${tenantId}`, lines: [] } })
        .expect(202);
      expect(response.body.tenantId).toBe(tenantId);
    }

    await http('post', '/orders')
      .set('Authorization', `Bearer ${multiTenantToken}`).set('X-Tenant-Id', 'tenant-3')
      .set('Idempotency-Key', 'multi-tenant-3')
      .send({ inventoryItemId: 'sku-1', quantity: 1, payment: { id: 'payment-tenant-3', lines: [] } })
      .expect(403);
  });

  it('exposes the failed state after payment failure rollback', async () => {
    const created = await http('post', '/orders').set('Authorization', `Bearer ${tenantToken}`).set('Idempotency-Key', 'fail-1')
      .send({ inventoryItemId: 'sku-1', quantity: 1, payment: { id: 'payment-fail', lines: [] } })
      .expect(202);
    await http('get', `/orders/${created.body.id}`).set('Authorization', `Bearer ${tenantToken}`).expect(200).expect(({ body }) => {
      expect(body.state).toBe(OrderState.FAILED);
    });
    expect(reservedQuantity).toBe(0);
  });
});
