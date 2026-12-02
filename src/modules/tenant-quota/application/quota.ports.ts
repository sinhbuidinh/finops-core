import type { SubscriptionPlan, Tenant } from '../domain/quota-policy.js';

export const TENANT_QUERY = Symbol('TENANT_QUERY');
export const QUOTA_READER = Symbol('QUOTA_READER');
export const QUOTA_USAGE = Symbol('QUOTA_USAGE');

export const TENANT_ADMIN = Symbol('TENANT_ADMIN');
export const RATE_LIMIT = Symbol('RATE_LIMIT');

export interface RateLimitPort {
  admitRequest(
    tenantId?: string,
  ): Promise<{ allowed: boolean; retryAfter: number }>;
}

export interface TenantAdminPort {
  createTenant(id: string, plan: SubscriptionPlan): Promise<Tenant | undefined>;
  switchPlan(id: string, plan: SubscriptionPlan): Promise<Tenant | undefined>;
}

export class TenantMissing extends Error {}

export interface TenantQueryPort {
  findTenant(id: string): Promise<Tenant | undefined>;
}

export interface QuotaReaderPort {
  checkOrder(tenantId: string): Promise<void>;
  rememberExhaustion(error: QuotaExceeded): Promise<void>;
}

// The caller supplies its order transaction so quota and order commit together.
export interface QuotaUsagePort<Transaction> {
  consumeOrder(
    transaction: Transaction,
    tenantId: string,
    amount: bigint,
  ): Promise<void>;
}

export class QuotaExceeded extends Error {
  constructor(
    readonly code: 'ORDER_AMOUNT_EXCEEDED' | 'MONTHLY_ORDER_QUOTA_EXCEEDED',
    readonly exhaustion?: { key: string; expiresAt: number },
  ) {
    super(code);
  }
}
