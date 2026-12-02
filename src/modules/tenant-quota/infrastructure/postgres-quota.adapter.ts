import { Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { POSTGRES_POOL } from '../../../shared/infrastructure/database/database.module.js';
import {
  QuotaExceeded,
  TenantMissing,
  type QuotaReaderPort,
  type QuotaUsagePort,
  type RateLimitPort,
  type TenantAdminPort,
  type TenantQueryPort,
} from '../application/quota.ports.js';
import {
  PLAN_QUOTAS,
  QuotaEvaluationPolicy,
  type SubscriptionPlan,
} from '../domain/quota-policy.js';
import { RedisQuotaCache } from './redis-quota-cache.js';

interface TenantSnapshot {
  id: string;
  plan: SubscriptionPlan;
  quota_revision: string;
  period: string;
  month_end: Date;
}

@Injectable()
export class PostgresQuotaAdapter
  implements
    TenantQueryPort,
    TenantAdminPort,
    QuotaReaderPort,
    QuotaUsagePort<PoolClient>,
    RateLimitPort
{
  constructor(
    @Inject(POSTGRES_POOL) private readonly pool: Pool,
    private readonly cache: RedisQuotaCache,
  ) {}

  async findTenant(id: string) {
    const { rows } = await this.pool.query<{
      id: string;
      plan: SubscriptionPlan;
    }>('SELECT id, plan FROM tenants WHERE id = $1', [id]);
    return rows[0];
  }

  async createTenant(id: string, plan: SubscriptionPlan) {
    const { rows } = await this.pool.query<{
      id: string;
      plan: SubscriptionPlan;
    }>(
      'INSERT INTO tenants (id, plan) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id, plan',
      [id, plan],
    );
    return rows[0];
  }

  async switchPlan(id: string, plan: SubscriptionPlan) {
    const { rows } = await this.pool.query<{
      id: string;
      plan: SubscriptionPlan;
    }>(
      `UPDATE tenants SET plan = $2,
          quota_revision = CASE WHEN plan <> $2 THEN gen_random_uuid() ELSE quota_revision END
        WHERE id = $1 RETURNING id, plan`,
      [id, plan],
    );
    return rows[0];
  }

  async checkOrder(tenantId: string): Promise<void> {
    const tenant = await this.snapshot(this.pool, tenantId);
    const { key } = this.monthlyExhaustion(tenant);
    if (await this.cache.isExhausted(key))
      throw new QuotaExceeded('MONTHLY_ORDER_QUOTA_EXCEEDED');
  }

  async consumeOrder(
    transaction: PoolClient,
    tenantId: string,
    amount: bigint,
  ): Promise<void> {
    const tenant = await this.snapshot(transaction, tenantId, true);
    const evaluation = QuotaEvaluationPolicy.evaluate(tenant.plan, amount, 0);
    if (evaluation === 'ORDER_AMOUNT_EXCEEDED')
      throw new QuotaExceeded(evaluation);

    const result = await transaction.query(
      `INSERT INTO tenant_monthly_order_usage (tenant_id, period, used) VALUES ($1, $2, 1)
       ON CONFLICT (tenant_id, period) DO UPDATE SET used = tenant_monthly_order_usage.used + 1
         WHERE tenant_monthly_order_usage.used < $3
       RETURNING used`,
      [tenantId, tenant.period, PLAN_QUOTAS[tenant.plan].maxMonthlyOrders],
    );
    if (!result.rowCount)
      throw new QuotaExceeded(
        'MONTHLY_ORDER_QUOTA_EXCEEDED',
        this.monthlyExhaustion(tenant),
      );
  }

  async rememberExhaustion(error: QuotaExceeded): Promise<void> {
    if (error.exhaustion)
      await this.cache.markExhausted(
        error.exhaustion.key,
        error.exhaustion.expiresAt,
      );
  }

  async admitRequest(
    tenantId: string | undefined,
    now = Date.now(),
  ): Promise<{ allowed: boolean; retryAfter: number }> {
    const tenant =
      tenantId === undefined
        ? undefined
        : await this.snapshot(this.pool, tenantId);
    const minute = Math.floor(now / 60_000);
    const expiresAt = (minute + 1) * 60_000;
    const retryAfter = Math.max(1, Math.ceil((expiresAt - Date.now()) / 1_000));
    const key =
      tenant && `finops:quota:rate:${tenant.quota_revision}:${minute}`;
    if (key && (await this.cache.isExhausted(key)))
      return { allowed: false, retryAfter };

    const result = await this.pool.query<{
      used: number | null;
      revision: string | null;
    }>(
      `WITH tenant AS MATERIALIZED (
         SELECT plan, quota_revision FROM tenants WHERE id = $3 FOR SHARE
       ), admitted AS (
         INSERT INTO quota_rate_windows (bucket, minute, used)
         SELECT $1, $2, 1 WHERE $3::text IS NULL OR EXISTS (SELECT 1 FROM tenant)
         ON CONFLICT (bucket) DO UPDATE
           SET minute = EXCLUDED.minute,
               used = CASE WHEN quota_rate_windows.minute < EXCLUDED.minute THEN 1 ELSE quota_rate_windows.used + 1 END
         WHERE quota_rate_windows.minute < EXCLUDED.minute
            OR (quota_rate_windows.minute = EXCLUDED.minute AND quota_rate_windows.used <
                CASE (SELECT plan FROM tenant)
                  WHEN 'GROWTH' THEN $5::int WHEN 'ENTERPRISE' THEN $6::int ELSE $4::int END)
         RETURNING used
       )
       SELECT (SELECT used FROM admitted) AS used, (SELECT quota_revision FROM tenant) AS revision`,
      [
        tenant ? `tenant:${tenant.id}` : 'platform',
        minute,
        tenantId ?? null,
        PLAN_QUOTAS.STARTER.requestsPerMinute,
        PLAN_QUOTAS.GROWTH.requestsPerMinute,
        PLAN_QUOTAS.ENTERPRISE.requestsPerMinute,
      ],
    );
    const admission = result.rows[0];
    const allowed = admission?.used != null;
    if (
      tenant &&
      key &&
      admission?.revision === tenant.quota_revision &&
      (!allowed ||
        admission.used === PLAN_QUOTAS[tenant.plan].requestsPerMinute)
    ) {
      await this.cache.markExhausted(key, expiresAt);
    }
    return { allowed, retryAfter };
  }

  private async snapshot(
    db: Pool | PoolClient,
    id: string,
    lock = false,
  ): Promise<TenantSnapshot> {
    const { rows } = await db.query<TenantSnapshot>(
      `SELECT id, plan, quota_revision,
              date_trunc('month', now() AT TIME ZONE 'UTC')::date::text AS period,
              (date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC' AS month_end
         FROM tenants WHERE id = $1 ${lock ? 'FOR SHARE' : ''}`,
      [id],
    );
    if (!rows[0]) throw new TenantMissing();
    return rows[0];
  }

  private monthlyExhaustion(tenant: TenantSnapshot) {
    return {
      key: `finops:quota:orders:${tenant.quota_revision}:${tenant.period}`,
      expiresAt: tenant.month_end.getTime(),
    };
  }
}
