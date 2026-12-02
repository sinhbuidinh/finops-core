import { Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { POSTGRES_POOL } from '../../../shared/infrastructure/database/database.module.js';
import type { ApprovalRepository } from '../application/approval.use-cases.js';
import type {
  AuditEntry,
  WorkflowInstance,
} from '../domain/workflow-instance.js';

const workflowColumns =
  'order_id AS "orderId", tenant_id AS "tenantId", state, steps, current_step AS "currentStep"';

@Injectable()
export class PostgresApprovalRepository implements ApprovalRepository<PoolClient> {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  async insert(tx: PoolClient, workflow: WorkflowInstance): Promise<void> {
    await tx.query(
      'INSERT INTO approval_workflows (order_id, tenant_id, state, steps, current_step) VALUES ($1, $2, $3, $4, $5)',
      [
        workflow.orderId,
        workflow.tenantId,
        workflow.state,
        JSON.stringify(workflow.steps),
        workflow.currentStep,
      ],
    );
  }

  async lock(tx: PoolClient, tenantId: string, orderId: string) {
    const result = await tx.query<WorkflowInstance>(
      `SELECT ${workflowColumns} FROM approval_workflows WHERE tenant_id = $1 AND order_id = $2 FOR UPDATE`,
      [tenantId, orderId],
    );
    return result.rows[0];
  }

  async update(tx: PoolClient, workflow: WorkflowInstance): Promise<void> {
    await tx.query(
      'UPDATE approval_workflows SET state = $3, current_step = $4 WHERE tenant_id = $1 AND order_id = $2',
      [
        workflow.tenantId,
        workflow.orderId,
        workflow.state,
        workflow.currentStep,
      ],
    );
  }

  async append(
    tx: PoolClient,
    orderId: string,
    entry: Omit<AuditEntry, 'timestamp'>,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO approval_audit_entries (order_id, actor_id, action, from_state, to_state, step, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        orderId,
        entry.actorId,
        entry.action,
        entry.fromState,
        entry.toState,
        entry.step,
        entry.reason,
      ],
    );
  }

  async get(tenantId: string, orderId: string) {
    const result = await this.pool.query<
      WorkflowInstance & {
        audit: (Omit<AuditEntry, 'timestamp'> & { timestamp: string })[];
      }
    >(
      `SELECT ${workflowColumns},
              COALESCE((SELECT jsonb_agg(jsonb_build_object(
                'actorId', actor_id, 'action', action, 'fromState', from_state, 'toState', to_state,
                'step', step, 'reason', reason, 'timestamp', occurred_at
              ) ORDER BY id) FROM approval_audit_entries WHERE order_id = workflow.order_id), '[]'::jsonb) AS audit
       FROM approval_workflows workflow WHERE tenant_id = $1 AND order_id = $2`,
      [tenantId, orderId],
    );
    const workflow = result.rows[0];
    return (
      workflow && {
        ...workflow,
        audit: workflow.audit.map((entry) => ({
          ...entry,
          timestamp: new Date(entry.timestamp),
        })),
      }
    );
  }
}
