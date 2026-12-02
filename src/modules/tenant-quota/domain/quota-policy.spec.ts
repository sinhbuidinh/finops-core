import {
  PLAN_QUOTAS,
  QuotaEvaluationPolicy,
  SUBSCRIPTION_PLANS,
} from './quota-policy.js';

describe('QuotaEvaluationPolicy', () => {
  it.each(SUBSCRIPTION_PLANS)('evaluates the limits for %s', (plan) => {
    const { maxMonthlyOrders, maxOrderAmountCents } = PLAN_QUOTAS[plan];
    expect(
      QuotaEvaluationPolicy.evaluate(
        plan,
        maxOrderAmountCents,
        maxMonthlyOrders - 1,
      ),
    ).toBe('ALLOWED');
    expect(
      QuotaEvaluationPolicy.evaluate(
        plan,
        maxOrderAmountCents,
        maxMonthlyOrders,
      ),
    ).toBe('MONTHLY_ORDER_QUOTA_EXCEEDED');
    expect(
      QuotaEvaluationPolicy.evaluate(
        plan,
        maxOrderAmountCents,
        maxMonthlyOrders + 1,
      ),
    ).toBe('MONTHLY_ORDER_QUOTA_EXCEEDED');
    expect(
      QuotaEvaluationPolicy.evaluate(plan, maxOrderAmountCents + 1n, 0),
    ).toBe('ORDER_AMOUNT_EXCEEDED');
    expect(QuotaEvaluationPolicy.evaluate(plan, 0n, 0)).toBe(
      'ORDER_AMOUNT_EXCEEDED',
    );
    expect(QuotaEvaluationPolicy.evaluate(plan, -1n, 0)).toBe(
      'ORDER_AMOUNT_EXCEEDED',
    );
  });
});
