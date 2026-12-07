import { Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import {
  requestContext,
  resolveCorrelationId,
} from '../../../common/request-context.js';
import { StructuredLogger } from '../../../common/structured-logger.js';
import { POSTGRES_POOL } from '../database/database.module.js';

export interface OutboxMessage {
  readonly eventId: string;
  readonly aggregateId: string;
  readonly eventName: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
  readonly attempts: number;
  readonly claimToken: string;
  readonly correlationId: string;
}

export interface EnqueueOutboxMessage {
  readonly eventId: string;
  readonly aggregateId: string;
  readonly eventName: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
}

export interface OutboxRetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

@Injectable()
export class OutboxRepository {
  private readonly logger = new StructuredLogger();
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  /** Pass the caller's transaction client so the event commits with domain state. */
  async enqueue(
    transaction: PoolClient,
    message: EnqueueOutboxMessage,
  ): Promise<void> {
    await transaction.query(
      `INSERT INTO outbox_events (event_id, aggregate_id, event_name, payload, occurred_at, correlation_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        message.eventId,
        message.aggregateId,
        message.eventName,
        message.payload,
        message.occurredAt,
        resolveCorrelationId(requestContext.getStore()?.correlationId),
      ],
    );
  }

  async claimBatch(
    batchSize: number,
    leaseMs: number,
    policy: OutboxRetryPolicy,
  ): Promise<OutboxMessage[]> {
    const expired = await this.pool.query<{
      event_id: string;
      aggregate_id: string;
      correlation_id: string;
      attempts: number;
    }>(
      `UPDATE outbox_events
          SET state = 'DEAD_LETTER', locked_at = NULL, locked_by = NULL,
              correlation_id = COALESCE(correlation_id, gen_random_uuid()::text),
              last_error = COALESCE(last_error, 'Maximum delivery attempts exceeded')
        WHERE state = 'PROCESSING' AND attempts >= $1
          AND locked_at <= now() - ($2 * interval '1 millisecond')
        RETURNING event_id, aggregate_id, correlation_id, attempts`,
      [policy.maxAttempts, leaseMs],
    );
    for (const row of expired.rows) {
      requestContext.run({ correlationId: row.correlation_id }, () => {
        this.logger.warn('Outbox lease expired at attempt limit', {
          action: 'expire-outbox-lease',
          outcome: 'DEAD_LETTER',
          eventId: row.event_id,
          aggregateId: row.aggregate_id,
          attempt: row.attempts,
        });
      });
    }

    const result = await this.pool.query<{
      event_id: string;
      aggregate_id: string;
      event_name: string;
      payload: Record<string, unknown>;
      occurred_at: Date;
      attempts: number;
      locked_by: string;
      correlation_id: string;
    }>(
      `WITH ready AS (
         SELECT event_id FROM outbox_events
          WHERE attempts < $3
            AND ((state = 'PENDING' AND available_at <= now())
              OR (state = 'PROCESSING'
                AND locked_at <= now() - ($2 * interval '1 millisecond')))
          ORDER BY available_at, created_at
          LIMIT $1
          FOR UPDATE SKIP LOCKED
       )
       UPDATE outbox_events AS event
          SET state = 'PROCESSING', attempts = event.attempts + 1,
              locked_at = now(), locked_by = gen_random_uuid(),
              correlation_id = COALESCE(event.correlation_id, gen_random_uuid()::text)
         FROM ready
        WHERE event.event_id = ready.event_id
       RETURNING event.event_id, event.aggregate_id, event.event_name,
                 event.payload, event.occurred_at, event.attempts, event.locked_by, event.correlation_id`,
      [batchSize, leaseMs, policy.maxAttempts],
    );

    return result.rows.map((row) => ({
      eventId: row.event_id,
      aggregateId: row.aggregate_id,
      eventName: row.event_name,
      payload: row.payload,
      occurredAt: row.occurred_at,
      attempts: row.attempts,
      claimToken: row.locked_by,
      correlationId: row.correlation_id,
    }));
  }

  async markPublished(eventId: string, claimToken: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE outbox_events
          SET state = 'PUBLISHED', published_at = now(), locked_at = NULL,
              locked_by = NULL, last_error = NULL
        WHERE event_id = $1 AND state = 'PROCESSING' AND locked_by = $2`,
      [eventId, claimToken],
    );
    return result.rowCount === 1;
  }

  async markFailed(
    event: OutboxMessage,
    claimToken: string,
    error: unknown,
    policy: OutboxRetryPolicy,
  ): Promise<'PENDING' | 'DEAD_LETTER' | undefined> {
    const delayMs = Math.min(
      policy.maxDelayMs,
      policy.baseDelayMs * 2 ** Math.max(0, event.attempts - 1),
    );
    const message = error instanceof Error ? error.message : String(error);
    const result = await this.pool.query<{ state: 'PENDING' | 'DEAD_LETTER' }>(
      `UPDATE outbox_events
          SET state = CASE WHEN attempts >= $3 THEN 'DEAD_LETTER' ELSE 'PENDING' END,
              available_at = now() + ($4 * interval '1 millisecond'),
              locked_at = NULL, locked_by = NULL, last_error = $5
        WHERE event_id = $1 AND state = 'PROCESSING' AND locked_by = $2
        RETURNING state`,
      [
        event.eventId,
        claimToken,
        policy.maxAttempts,
        delayMs,
        message.slice(0, 4000),
      ],
    );
    return result.rows[0]?.state;
  }
}
