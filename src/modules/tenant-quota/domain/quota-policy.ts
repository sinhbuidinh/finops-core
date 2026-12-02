export const SUBSCRIPTION_PLANS = ['STARTER', 'GROWTH', 'ENTERPRISE'] as const;
export type SubscriptionPlan = (typeof SUBSCRIPTION_PLANS)[number];

export interface QuotaPolicy {
  maxMonthlyOrders: number;
  maxOrderAmountCents: bigint;
  requestsPerMinute: number;
}

export interface Tenant {
  id: string;
  plan: SubscriptionPlan;
}

export const PLAN_QUOTAS: Readonly<
  Record<SubscriptionPlan, Readonly<QuotaPolicy>>
> = {
  STARTER: {
    maxMonthlyOrders: 100,
    maxOrderAmountCents: 1_000_000n,
    requestsPerMinute: 60,
  },
  GROWTH: {
    maxMonthlyOrders: 1_000,
    maxOrderAmountCents: 10_000_000n,
    requestsPerMinute: 300,
  },
  ENTERPRISE: {
    maxMonthlyOrders: 10_000,
    maxOrderAmountCents: 100_000_000n,
    requestsPerMinute: 1_200,
  },
};

export class QuotaEvaluationPolicy {
  static evaluate(
    plan: SubscriptionPlan,
    amount: bigint,
    monthlyOrders: number,
  ) {
    const quota = PLAN_QUOTAS[plan];
    if (amount <= 0n || amount > quota.maxOrderAmountCents)
      return 'ORDER_AMOUNT_EXCEEDED';
    if (monthlyOrders >= quota.maxMonthlyOrders)
      return 'MONTHLY_ORDER_QUOTA_EXCEEDED';
    return 'ALLOWED';
  }
}
