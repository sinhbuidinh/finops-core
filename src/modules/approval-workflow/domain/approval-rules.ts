import { currencyCode } from '../../../shared/domain/currency-code.js';

export interface ApprovalRuleContext {
  readonly tenantId: string;
  readonly amountMinorUnits: bigint;
  readonly currency: string;
  readonly metadata?: Readonly<Record<string, boolean>>;
}

export interface ApprovalRuleEvaluator {
  readonly type: string;
  compile(parameters: unknown): (order: ApprovalRuleContext) => boolean;
}

export class AmountThresholdRuleEvaluator implements ApprovalRuleEvaluator {
  readonly type = 'amount-threshold';

  compile(parameters: unknown) {
    const { minorUnits, currency } = ruleObject(parameters);
    if (
      typeof minorUnits !== 'string' ||
      !/^\d{1,19}$/.test(minorUnits) ||
      BigInt(minorUnits) <= 0n ||
      BigInt(minorUnits) > 9223372036854775807n ||
      typeof currency !== 'string'
    ) {
      throw new Error(
        'Amount threshold requires positive bigint minorUnits and a currency',
      );
    }
    const threshold = BigInt(minorUnits);
    const code = currencyCode(currency);
    return (order: ApprovalRuleContext) =>
      order.currency === code && order.amountMinorUnits >= threshold;
  }
}

export class CurrencyRuleEvaluator implements ApprovalRuleEvaluator {
  readonly type = 'currency';

  compile(parameters: unknown) {
    const { currency } = ruleObject(parameters);
    if (typeof currency !== 'string')
      throw new Error('Currency rule requires a currency');
    const code = currencyCode(currency);
    return (order: ApprovalRuleContext) => order.currency === code;
  }
}

export class MetadataFlagRuleEvaluator implements ApprovalRuleEvaluator {
  readonly type = 'metadata-flag';

  compile(parameters: unknown) {
    const { flag } = ruleObject(parameters);
    if (typeof flag !== 'string' || !flag.trim())
      throw new Error('Metadata rule requires a flag');
    return (order: ApprovalRuleContext) =>
      order.metadata !== undefined &&
      Object.hasOwn(order.metadata, flag) &&
      order.metadata[flag] === true;
  }
}

export function ruleObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a rule object');
  }
  return value as Record<string, unknown>;
}
