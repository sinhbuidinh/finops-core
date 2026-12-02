import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../shared/infrastructure/database/database.module.js';
import {
  QUOTA_READER,
  QUOTA_USAGE,
  RATE_LIMIT,
  TENANT_ADMIN,
  TENANT_QUERY,
} from './application/quota.ports.js';
import { PostgresQuotaAdapter } from './infrastructure/postgres-quota.adapter.js';
import { RedisQuotaCache } from './infrastructure/redis-quota-cache.js';
import { QuotaGuard } from './presentation/quota.guard.js';

@Module({
  imports: [DatabaseModule],
  providers: [
    PostgresQuotaAdapter,
    RedisQuotaCache,
    QuotaGuard,
    { provide: QUOTA_READER, useExisting: PostgresQuotaAdapter },
    { provide: QUOTA_USAGE, useExisting: PostgresQuotaAdapter },
    { provide: RATE_LIMIT, useExisting: PostgresQuotaAdapter },
    { provide: TENANT_ADMIN, useExisting: PostgresQuotaAdapter },
    { provide: TENANT_QUERY, useExisting: PostgresQuotaAdapter },
  ],
  exports: [
    QuotaGuard,
    QUOTA_READER,
    QUOTA_USAGE,
    RATE_LIMIT,
    TENANT_ADMIN,
    TENANT_QUERY,
  ],
})
export class TenantQuotaModule {}
