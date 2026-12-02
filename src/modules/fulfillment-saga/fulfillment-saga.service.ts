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
import { OrderState, OrderStateMachine } from './domain/order-state-machine.js';
import { StartWorkflowUseCase, SubmitApprovalDecisionUseCase } from '../approval-workflow/application/approval.use-cases.js';
import type { ApprovalCommand } from '../approval-workflow/domain/workflow-instance.js';

type OrderInput = Pick<FulfillmentContext, 'tenantId' | 'inventoryItemId' | 'quantity' | 'payment'> & {
  metadata?: Record<string, boolean>;
};

@Injectable()
export class FulfillmentSagaService {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool, private readonly idempotency: IdempotencyStore, private readonly ledger: LedgerService,
    @Inject(QUOTA_READER) private readonly quotaReader: QuotaReaderPort,
    @Inject(QUOTA_USAGE) private readonly quotaUsage: QuotaUsagePort<PoolClient>,
    private readonly startWorkflow: StartWorkflowUseCase<PoolClient>,
    private readonly submitDecision: SubmitApprovalDecisionUseCase<PoolClient>,
  ) {}

  async createOrder(input: OrderInput, key: string, actorUserId: string) {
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
      || (input.metadata !== undefined && (!input.metadata || typeof input.metadata !== 'object'
        || Array.isArray(input.metadata) || Object.values(input.metadata).some((flag) => typeof flag !== 'boolean')))
      || (input.payment.postedAt !== undefined && Number.isNaN(new Date(input.payment.postedAt).getTime()))) {
      throw new BadRequestException('Invalid order payload');
    }
    const wallet = await this.ledger.requireWalletOwner(input.payment.walletId, input.tenantId, actorUserId);

    const amount = BigInt(input.payment.amount.minorUnits);
    const id = randomUUID();
    const steps = this.startWorkflow.plan({
      tenantId: input.tenantId, currency: input.payment.amount.currency, amountMinorUnits: amount, metadata: input.metadata,
    });
    const sagaId = steps.length ? null : randomUUID();
    const state = steps.length ? OrderState.PENDING_APPROVAL : OrderState.APPROVED;
    const response = { id, tenantId: input.tenantId, state, sagaId };
    const persistedInput = {
      tenantId: input.tenantId,
      inventoryItemId: input.inventoryItemId,
      quantity: input.quantity,
      actorUserId,
      metadata: input.metadata,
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
        await client.query(`INSERT INTO fulfillment_orders (id, tenant_id, state, saga_id, payload) VALUES ($1, $2, $3, $4, $5)`, [id, input.tenantId, state, sagaId, persistedInput]);
        await this.ledger.authorizeOrderPayment(client, {
          orderId: id, tenantId: input.tenantId, actorUserId, walletId: wallet.walletId,
          accountId: wallet.ledgerAccountId, amount: input.payment.amount,
        });
        if (sagaId) {
          await this.enqueue(client, { ...persistedInput, orderId: id, sagaId, holdOrderId: id });
        } else {
          await this.startWorkflow.execute(client, { orderId: id, tenantId: input.tenantId, actorId: actorUserId, steps });
        }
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

  async decideApproval(tenantId: string, id: string, actorId: string, command: ApprovalCommand, key: string) {
    if (!key?.trim()) throw new BadRequestException('Idempotency-Key header is required');
    const idem = this.key(`approvals:${id}:decisions`, tenantId, key, JSON.stringify({ actorId, ...command }));
    const claim = await this.idempotency.acquire(idem);
    if (claim.kind === 'completed') return claim.responseBody;
    if (claim.kind === 'in_progress') throw new ConflictException('Request with this Idempotency-Key is in progress');
    if (claim.kind === 'key_reused') throw new ConflictException('Idempotency-Key was already used with a different request');
    try {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const workflow = await this.submitDecision.execute(client, { tenantId, orderId: id, actorId, command });
        const sagaId = workflow.state === OrderState.APPROVED ? randomUUID() : null;
        if (workflow.state !== OrderState.PENDING_APPROVAL) {
          const state = OrderStateMachine.transition(OrderState.PENDING_APPROVAL, workflow.state);
          const result = await client.query<{ payload: Omit<FulfillmentContext, 'orderId' | 'sagaId'> }>(
            `UPDATE fulfillment_orders SET state = $3, saga_id = $4, updated_at = now()
             WHERE tenant_id = $1 AND id = $2 AND state = $5 RETURNING payload`,
            [tenantId, id, state, sagaId, OrderState.PENDING_APPROVAL],
          );
          const order = result.rows[0];
          if (!order) throw new ConflictException('Order is no longer pending approval');
          if (sagaId) await this.enqueue(client, { ...order.payload, orderId: id, sagaId, holdOrderId: id });
        }
        const response = { ...workflow, sagaId };
        await this.idempotency.complete(idem, claim.ownerToken, 200, response, undefined, client);
        await client.query('COMMIT');
        return response;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      await this.idempotency.release(idem, claim.ownerToken).catch(() => undefined);
      throw error;
    }
  }

  async getOrder(tenantId: string, id: string) {
    const result = await this.pool.query<{ id: string; tenant_id: string; state: string; saga_id: string | null; created_at: Date }>(
      'SELECT id, tenant_id, state, saga_id, created_at FROM fulfillment_orders WHERE tenant_id = $1 AND id = $2', [tenantId, id],
    );
    const order = result.rows[0];
    if (!order) throw new NotFoundException('Order not found');
    return { id: order.id, tenantId: order.tenant_id, state: order.state, sagaId: order.saga_id, createdAt: order.created_at };
  }

  private async enqueue(client: PoolClient, input: FulfillmentContext): Promise<void> {
    await client.query('INSERT INTO fulfillment_saga_jobs (saga_id, order_id, payload) VALUES ($1, $2, $3)',
      [input.sagaId, input.orderId, input]);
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
