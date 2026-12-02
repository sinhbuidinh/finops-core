import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { PLAN_QUOTAS } from '../../src/modules/tenant-quota/domain/quota-policy.js';
import { PostgresQuotaAdapter } from '../../src/modules/tenant-quota/infrastructure/postgres-quota.adapter.js';
import { RedisQuotaCache } from '../../src/modules/tenant-quota/infrastructure/redis-quota-cache.js';
import {
  QuotaExceeded,
  TenantMissing,
} from '../../src/modules/tenant-quota/application/quota.ports.js';
import {
  describeWithTestDatabase,
  testDatabaseUrl,
} from '../helpers/test-database.js';

describeWithTestDatabase('tenant quota adapters', () => {
  const schema = `quota_it_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: testDatabaseUrl });
  const pool = new Pool({
    connectionString: testDatabaseUrl,
    options: `-c search_path=${schema}`,
    max: 12,
  });
  const cache = new RedisQuotaCache();
  const quotas = new PostgresQuotaAdapter(pool, cache);
  const fallback = new PostgresQuotaAdapter(pool, new RedisQuotaCache());
  const redisUrl = process.env.QUOTA_TEST_REDIS_URL;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    const migrations = join(
      process.cwd(),
      'src/shared/infrastructure/database/migrations',
    );
    for (const file of readdirSync(migrations)
      .filter((file) => file.endsWith('.sql'))
      .sort()) {
      await pool.query(readFileSync(join(migrations, file), 'utf8'));
    }
    if (redisUrl) await cache.connect(redisUrl);
  }, 30_000);

  afterAll(async () => {
    cache.onModuleDestroy();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  it('returns tenant plans by ID and reports absent tenants', async () => {
    await expect(quotas.findTenant('lookup')).resolves.toBeUndefined();
    await quotas.createTenant('lookup', 'GROWTH');
    await expect(quotas.findTenant('lookup')).resolves.toEqual({
      id: 'lookup',
      plan: 'GROWTH',
    });
  });

  it('rejects quotas for a tenant missing from PostgreSQL', async () => {
    await expect(quotas.checkOrder('missing-tenant')).rejects.toBeInstanceOf(
      TenantMissing,
    );
  });

  it('denies cached monthly and rate exhaustion without recording rate usage', async () => {
    await quotas.createTenant('cache-denied', 'STARTER');
    const cached = new RedisQuotaCache();
    const isExhausted = vi.spyOn(cached, 'isExhausted').mockResolvedValue(true);
    const adapter = new PostgresQuotaAdapter(pool, cached);

    await expect(adapter.checkOrder('cache-denied')).rejects.toMatchObject({
      code: 'MONTHLY_ORDER_QUOTA_EXCEEDED',
    });
    await expect(adapter.admitRequest('cache-denied')).resolves.toEqual({
      allowed: false,
      retryAfter: expect.any(Number),
    });
    expect(isExhausted).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/^finops:quota:orders:/),
    );
    expect(isExhausted).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/^finops:quota:rate:/),
    );
    const usage = await pool.query(
      'SELECT used FROM quota_rate_windows WHERE bucket = $1',
      ['tenant:cache-denied'],
    );
    expect(usage.rows).toEqual([]);
  });

  it('shares rate usage across instances, tenants and minute windows', async () => {
    await quotas.createTenant('burst', 'STARTER');
    await quotas.createTenant('other', 'STARTER');
    const limit = PLAN_QUOTAS.STARTER.requestsPerMinute;
    const now = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
    const burst = await Promise.all(
      Array.from({ length: limit + 12 }, (_, i) =>
        (i % 2 ? quotas : fallback).admitRequest('burst', now),
      ),
    );
    expect(burst.filter(({ allowed }) => allowed)).toHaveLength(limit);
    expect((await quotas.admitRequest('burst', now)).allowed).toBe(false);
    expect((await fallback.admitRequest('burst', now)).allowed).toBe(false);
    expect((await quotas.admitRequest('other', now)).allowed).toBe(true);
    await quotas.switchPlan('burst', 'GROWTH');
    expect((await quotas.admitRequest('burst', now)).allowed).toBe(true);
    expect(
      (
        await pool.query(
          "SELECT used FROM quota_rate_windows WHERE bucket = 'tenant:burst'",
        )
      ).rows[0]?.used,
    ).toBe(limit + 1);
    expect((await quotas.admitRequest('burst', now + 60_000)).allowed).toBe(
      true,
    );
    expect(
      (
        await pool.query(
          "SELECT used FROM quota_rate_windows WHERE bucket = 'tenant:burst'",
        )
      ).rows[0]?.used,
    ).toBe(1);
  });

  it('consumes monthly usage atomically, rolls it back with orders, and preserves it across upgrades', async () => {
    await quotas.createTenant('orders', 'STARTER');
    const limit = PLAN_QUOTAS.STARTER.maxMonthlyOrders;
    await pool.query(
      `INSERT INTO tenant_monthly_order_usage VALUES
      ('orders', date_trunc('month', now() AT TIME ZONE 'UTC')::date, $1),
      ('orders', (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 month')::date, $2)`,
      [limit - 1, limit],
    );
    await consume('ROLLBACK');
    const burst = await Promise.allSettled(
      Array.from({ length: 12 }, () => consume('COMMIT')),
    );
    expect(
      burst.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const denial = burst.find((result) => result.status === 'rejected');
    if (
      denial?.status !== 'rejected' ||
      !(denial.reason instanceof QuotaExceeded)
    )
      throw new Error('Expected quota exhaustion');
    expect(denial.reason.code).toBe('MONTHLY_ORDER_QUOTA_EXCEEDED');
    await quotas.rememberExhaustion(denial.reason);
    if (redisUrl)
      await expect(quotas.checkOrder('orders')).rejects.toMatchObject({
        code: 'MONTHLY_ORDER_QUOTA_EXCEEDED',
      });
    await expect(fallback.checkOrder('orders')).resolves.toBeUndefined();
    await quotas.switchPlan('orders', 'GROWTH');
    await expect(quotas.checkOrder('orders')).resolves.toBeUndefined();
    await consume('COMMIT');
    await quotas.switchPlan('orders', 'STARTER');
    await expect(consume('COMMIT')).rejects.toMatchObject({
      code: 'MONTHLY_ORDER_QUOTA_EXCEEDED',
    });
    expect(
      (
        await pool.query(
          "SELECT used FROM tenant_monthly_order_usage WHERE tenant_id = 'orders' ORDER BY period DESC",
        )
      ).rows,
    ).toEqual([{ used: limit + 1 }, { used: limit }]);
  });

  async function consume(end: 'COMMIT' | 'ROLLBACK') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await quotas.consumeOrder(client, 'orders', 1n);
      await client.query(end);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
});
