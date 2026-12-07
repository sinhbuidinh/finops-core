import {
  Inject,
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Pool } from 'pg';
import {
  requestContext,
  resolveCorrelationId,
} from '../../../common/request-context.js';
import {
  StructuredLogger,
  errorType,
} from '../../../common/structured-logger.js';
import { POSTGRES_POOL } from '../../../shared/infrastructure/database/database.module.js';
import type { FulfillmentContext } from '../application/saga-steps.js';
import { FulfillmentSaga } from '../application/fulfillment-saga.js';
import { SagaJobState } from '../application/saga-job-state.js';
import { OrderState } from '../domain/order-state-machine.js';

interface SagaJobRow {
  saga_id: string;
  order_id: string;
  payload: FulfillmentContext;
  attempts: number;
  correlation_id: string | null;
}

@Injectable()
export class FulfillmentSagaWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new StructuredLogger();
  private timer?: NodeJS.Timeout;
  private busy = false;
  constructor(
    @Inject(POSTGRES_POOL) private readonly pool: Pool,
    private readonly saga: FulfillmentSaga,
  ) {}
  onModuleInit(): void {
    this.timer = setInterval(
      () => void this.runOnce(),
      Number(process.env.SAGA_POLL_INTERVAL_MS ?? 1000),
    );
    this.timer.unref();
    void this.runOnce();
  }
  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const row = await this.claim();
      if (row) {
        await requestContext.run(
          { correlationId: row.correlationId },
          async () => {
            try {
              await this.process(row);
            } catch (error) {
              this.logger.error('Could not record saga attempt result', {
                sagaId: row.saga_id,
                orderId: row.order_id,
                attempt: row.attempts + 1,
                action: 'record-saga-result',
                outcome: 'failed',
                errorType: errorType(error),
              });
            }
          },
        );
      }
    } catch (error) {
      this.logger.error('Saga poll failed', {
        action: 'poll-saga',
        outcome: 'failed',
        errorType: errorType(error),
      });
    } finally {
      this.busy = false;
    }
  }

  private async claim(): Promise<
    (SagaJobRow & { correlationId: string }) | undefined
  > {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      const claimed = await db.query<SagaJobRow>(
        `SELECT saga_id, order_id, payload, attempts, correlation_id FROM fulfillment_saga_jobs
          WHERE (state = '${SagaJobState.PENDING}' AND available_at <= now())
             OR (state = '${SagaJobState.RUNNING}' AND locked_at <= now() - interval '60 seconds')
          ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1`,
      );
      const row = claimed.rows[0];
      if (!row) {
        await db.query('COMMIT');
        return;
      }
      const correlationId = resolveCorrelationId(row.correlation_id);
      await db.query(
        `UPDATE fulfillment_saga_jobs SET state = '${SagaJobState.RUNNING}', attempts = attempts + 1, locked_at = now(), correlation_id = $2 WHERE saga_id = $1`,
        [row.saga_id, correlationId],
      );
      await db.query(
        `UPDATE fulfillment_orders SET state = $2, updated_at = now() WHERE id = $1 AND state = $3`,
        [row.order_id, OrderState.RESERVING_STOCK, OrderState.APPROVED],
      );
      await db.query('COMMIT');
      return { ...row, correlationId };
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }
  }

  private async process(
    row: SagaJobRow & { correlationId: string },
  ): Promise<void> {
    const fields = {
      sagaId: row.saga_id,
      orderId: row.order_id,
      attempt: row.attempts + 1,
    };
    const startedAt = performance.now();
    this.logger.log('Saga job claimed', {
      ...fields,
      action: 'claim-saga',
      outcome: 'success',
    });
    try {
      await this.saga.execute({
        ...row.payload,
        attempt: fields.attempt,
        sagaId: row.saga_id,
        onPaymentStarting: async () => {
          const changed = await this.pool.query(
            `UPDATE fulfillment_orders SET state = $2, updated_at = now()
              WHERE id = $1 AND state IN ($3, $2)`,
            [
              row.order_id,
              OrderState.SETTLING_PAYMENT,
              OrderState.RESERVING_STOCK,
            ],
          );
          if (!changed.rowCount)
            throw new Error(
              'Order is no longer available for payment settlement',
            );
        },
      });
      await this.finish(row.saga_id, row.order_id, SagaJobState.COMPLETED, {
        sagaId: row.saga_id,
        orderId: row.order_id,
      });
      this.logger.log('Saga completed', {
        ...fields,
        action: 'finish-saga',
        outcome: 'completed',
        durationMs: performance.now() - startedAt,
      });
    } catch (error) {
      this.logger.warn('Saga attempt failed', {
        ...fields,
        action: 'execute-saga',
        outcome: 'failed',
        errorType: errorType(error),
        durationMs: performance.now() - startedAt,
      });
      const maxAttempts = Number(process.env.SAGA_MAX_ATTEMPTS ?? 5);
      const compensationFailed = error instanceof AggregateError;
      const terminal = !compensationFailed && row.attempts + 1 >= maxAttempts;
      const delay = Math.min(300_000, 1000 * 2 ** row.attempts);
      const message =
        error instanceof Error
          ? error.message.slice(0, 4000)
          : String(error).slice(0, 4000);
      if (terminal) {
        await this.finish(row.saga_id, row.order_id, SagaJobState.FAILED, {
          sagaId: row.saga_id,
          orderId: row.order_id,
          error: error instanceof Error ? error.message : String(error),
        });
        this.logger.warn('Saga failed', {
          ...fields,
          action: 'finish-saga',
          outcome: 'failed',
        });
      } else {
        await this.pool.query(
          `UPDATE fulfillment_saga_jobs SET state = '${SagaJobState.PENDING}', locked_at = NULL, available_at = now() + ($2 * interval '1 millisecond'), last_error = $3
            WHERE saga_id = $1 AND state = '${SagaJobState.RUNNING}'`,
          [row.saga_id, delay, message],
        );
        this.logger.warn('Saga retry scheduled', {
          ...fields,
          action: 'retry-saga',
          outcome: 'scheduled',
          delayMs: delay,
        });
      }
    }
  }

  private async finish(
    sagaId: string,
    orderId: string,
    state: typeof SagaJobState.COMPLETED | typeof SagaJobState.FAILED,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE fulfillment_saga_jobs SET state = $2, locked_at = NULL, completed_at = now() WHERE saga_id = $1`,
        [sagaId, state],
      );
      const orderState =
        state === SagaJobState.COMPLETED
          ? OrderState.CONFIRMED
          : OrderState.FAILED;
      const allowedStates =
        state === SagaJobState.COMPLETED
          ? [OrderState.SETTLING_PAYMENT, OrderState.CONFIRMED]
          : [
              OrderState.RESERVING_STOCK,
              OrderState.SETTLING_PAYMENT,
              OrderState.FAILED,
            ];
      const order = await client.query(
        `UPDATE fulfillment_orders SET state = $2, updated_at = now() WHERE id = $1 AND state = ANY($3::text[])`,
        [orderId, orderState, allowedStates],
      );
      if (!order.rowCount)
        throw new Error(`Order ${orderId} cannot be marked ${orderState}`);
      const eventId = randomUUID();
      await client.query(
        `INSERT INTO outbox_events (event_id, aggregate_id, event_name, payload, occurred_at, correlation_id)
         VALUES ($1, $2, $3, $4, now(), $5) ON CONFLICT (event_id) DO NOTHING`,
        [
          eventId,
          orderId,
          `FulfillmentSaga${state}`,
          payload,
          requestContext.getStore()?.correlationId,
        ],
      );
      await client.query('COMMIT');
      this.logger.log('Saga outcome recorded', {
        sagaId,
        orderId,
        eventId,
        action: 'enqueue-outbox',
        outcome: state,
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
