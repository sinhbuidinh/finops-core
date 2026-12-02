import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { DomainConflictError } from '../../shared/domain/domain-error.js';
import { POSTGRES_POOL } from '../../shared/infrastructure/database/database.module.js';
import { IdempotencyStore, type IdempotencyKeyInput } from '../../shared/infrastructure/idempotency/idempotency-store.js';
import type { FulfillmentContext } from './application/saga-steps.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { QUOTA_READER, QUOTA_USAGE, QuotaExceeded, type QuotaReaderPort, type QuotaUsagePort } from '../tenant-quota/application/quota.ports.js';
import { SagaJobState } from './application/saga-job-state.js';
import { OrderState } from './domain/order-state-machine.js';

@Injectable()
export class FulfillmentSagaService {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool, private readonly idempotency: IdempotencyStore, private readonly ledger: LedgerService,
    @Inject(QUOTA_READER) private readonly quotaReader: QuotaReaderPort,
    @Inject(QUOTA_USAGE) private readonly quotaUsage: QuotaUsagePort<PoolClient>,
  ) {}

  async createOrder(input: { tenantId: string; inventoryItemId: string; quantity: number; payment: FulfillmentContext['payment'] }, key: string, actorUserId: string) {
    if (!key?.trim()) throw new BadRequestException('Idempotency-Key header is required');
    const paymentFields = input.payment && typeof input.payment === 'object' ? Object.keys(input.payment) : [];
    const minorUnits: unknown = input.payment?.amount?.minorUnits;
    const validAmount = typeof minorUnits === 'string' ? /^\d+$/.test(minorUnits)
      : typeof minorUnits === 'number' && Number.isSafeInteger(minorUnits) && minorUnits >= 0;
    if (!input.tenantId?.trim() || typeof input.inventoryItemId !== 'string' || !input.inventoryItemId.trim()
      || !Number.isInteger(input.quantity) || input.quantity <= 0
      || typeof input.payment?.id !== 'string' || !input.payment.id.trim()
      || typeof input.payment.description !== 'string' || !input.payment.description.trim()
      || typeof input.payment.walletId !== 'string' || !input.payment.walletId.trim()
      || !validAmount || typeof input.payment.amount?.currency !== 'string' || !input.payment.amount.currency.trim()
      || paymentFields.some((field) => !['id', 'description', 'walletId', 'amount', 'postedAt'].includes(field))
      || (input.payment.postedAt !== undefined && Number.isNaN(new Date(input.payment.postedAt).getTime()))) {
      throw new BadRequestException('Invalid order payload');
    }
    const wallet = await this.ledger.requireWalletOwner(input.payment.walletId, input.tenantId, actorUserId);

    const amount = BigInt(input.payment.amount.minorUnits);
    const id = randomUUID();
    const sagaId = randomUUID();
    const response = { id, tenantId: input.tenantId, state: OrderState.APPROVED, sagaId };
    const persistedInput = {
      tenantId: input.tenantId,
      inventoryItemId: input.inventoryItemId,
      quantity: input.quantity,
      actorUserId,
      payment: { ...input.payment, postedAt: input.payment.postedAt ?? new Date().toISOString() },
    };
    const idem = this.key('orders:create', input.tenantId, key, JSON.stringify(input));
    const claim = await this.idempotency.acquire(idem);
    if (claim.kind === 'completed') return claim.responseBody;
    if (claim.kind === 'in_progress') throw new ConflictException('Request with this Idempotency-Key is in progress');
    if (claim.kind === 'key_reused') throw new ConflictException('Idempotency-Key was already used with a different request');
    try {
      await this.quotaReader.checkOrder(input.tenantId);
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        await this.quotaUsage.consumeOrder(client, input.tenantId, amount);
        await client.query(`INSERT INTO fulfillment_orders (id, tenant_id, state, saga_id, payload) VALUES ($1, $2, $5, $3, $4)`, [id, input.tenantId, sagaId, persistedInput, OrderState.APPROVED]);
        await this.ledger.authorizeOrderPayment(client, {
          orderId: id, tenantId: input.tenantId, actorUserId, walletId: wallet.walletId,
          accountId: wallet.ledgerAccountId, amount: input.payment.amount,
        });
        await client.query(`INSERT INTO fulfillment_saga_jobs (saga_id, order_id, payload) VALUES ($1, $2, $3)`, [sagaId, id, { ...persistedInput, orderId: id, sagaId, holdOrderId: id }]);
        await this.idempotency.complete(idem, claim.ownerToken, 202, response, undefined, client);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
      finally { client.release(); }
      return response;
    } catch (error) {
      await this.idempotency.release(idem, claim.ownerToken).catch(() => undefined);
      if (error instanceof DomainConflictError && error.code === 'INSUFFICIENT_WALLET_BALANCE') {
        throw new ConflictException({ code: error.code, message: error.message });
      }
      if (error instanceof QuotaExceeded) {
        await this.quotaReader.rememberExhaustion(error);
        throw new UnprocessableEntityException({
          code: error.code,
          message: error.code === 'ORDER_AMOUNT_EXCEEDED' ? 'Order amount is outside plan limits' : 'Monthly order quota exceeded',
        });
      }
      throw error;
    }
  }

  async getOrder(tenantId: string, id: string) {
    const result = await this.pool.query<{ id: string; tenant_id: string; state: string; saga_id: string; created_at: Date }>(
      'SELECT id, tenant_id, state, saga_id, created_at FROM fulfillment_orders WHERE tenant_id = $1 AND id = $2', [tenantId, id],
    );
    const order = result.rows[0];
    if (!order) throw new NotFoundException('Order not found');
    return { id: order.id, tenantId: order.tenant_id, state: order.state, sagaId: order.saga_id, createdAt: order.created_at };
  }

  async cancelOrder(tenantId: string, id: string, key: string) {
    if (!key?.trim()) throw new BadRequestException('Idempotency-Key header is required');
    const idem = this.key(`orders:${id}:cancel`, tenantId, key, id);
    const claim = await this.idempotency.acquire(idem);
    if (claim.kind === 'completed') return claim.responseBody;
    if (claim.kind === 'in_progress') throw new ConflictException('Request with this Idempotency-Key is in progress');
    if (claim.kind === 'key_reused') throw new ConflictException('Idempotency-Key was already used with a different request');
    try {
      const client = await this.pool.connect();
      let response: { id: string; state: string };
      try {
        await client.query('BEGIN');
        const result = await client.query<{ id: string; state: string; saga_id: string }>(`SELECT id, state, saga_id FROM fulfillment_orders WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, id]);
        const order = result.rows[0];
        if (!order) throw new NotFoundException('Order not found');
        if (order.state !== OrderState.APPROVED) throw new ConflictException(`Order cannot be cancelled from ${order.state}`);
        await client.query(`UPDATE fulfillment_orders SET state = $2, updated_at = now() WHERE id = $1`, [id, OrderState.CANCELLED]);
        await client.query(`UPDATE fulfillment_saga_jobs SET state = '${SagaJobState.FAILED}', last_error = 'Order cancelled', completed_at = now() WHERE saga_id = $1 AND state = '${SagaJobState.PENDING}'`, [order.saga_id]);
        response = { id, state: OrderState.CANCELLED };
        await this.idempotency.complete(idem, claim.ownerToken, 200, response, undefined, client);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
      finally { client.release(); }
      return response;
    } catch (error) { await this.idempotency.release(idem, claim.ownerToken).catch(() => undefined); throw error; }
  }

  private key(scope: string, tenantId: string, key: string, fingerprintPayload: string): IdempotencyKeyInput {
    return { scope: `${scope}:tenant:${tenantId}`, key, fingerprint: `${scope}:${fingerprintPayload}` };
  }

  async start(input: Omit<FulfillmentContext, 'sagaId'> & { sagaId?: string }): Promise<{ sagaId: string }> {
    const sagaId = input.sagaId ?? randomUUID();
    await this.pool.query(
      `INSERT INTO fulfillment_saga_jobs (saga_id, order_id, payload)
       VALUES ($1, $2, $3) ON CONFLICT (saga_id) DO NOTHING`,
      [sagaId, input.orderId, { ...input, sagaId }],
    );
    return { sagaId };
  }
}
