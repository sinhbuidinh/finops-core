import { DomainValidationError } from '../../../shared/domain/domain-error.js';

export const LEDGER_ACCOUNT_TYPES = [
  'ASSET',
  'LIABILITY',
  'EQUITY',
  'REVENUE',
  'EXPENSE',
] as const;

export type LedgerAccountType = (typeof LEDGER_ACCOUNT_TYPES)[number];

/** Ownership is separate from accounting classification (for example, ASSET). */
export const LEDGER_ACCOUNT_SCOPES = ['TENANT', 'PLATFORM'] as const;
export type LedgerAccountScope = (typeof LEDGER_ACCOUNT_SCOPES)[number];

/** Stable keys identify platform-controlled accounts; account IDs remain opaque. */
export const PLATFORM_ACCOUNT_KEYS = {
  ORDER_CLEARING: 'ORDER_CLEARING',
} as const;
export type PlatformAccountKey = (typeof PLATFORM_ACCOUNT_KEYS)[keyof typeof PLATFORM_ACCOUNT_KEYS];

/** A chart-of-accounts entry. Balances are derived from journal entries. */
export class LedgerAccount {
  private constructor(
    readonly id: string,
    readonly name: string,
    readonly type: LedgerAccountType,
    readonly scope: LedgerAccountScope,
    readonly systemKey?: PlatformAccountKey,
  ) {}

  static create(input: {
    id: string;
    name: string;
    type: LedgerAccountType;
    scope?: LedgerAccountScope;
    systemKey?: PlatformAccountKey;
  }): LedgerAccount {
    if (!input.id.trim()) throw new DomainValidationError('Account id is required', 'INVALID_LEDGER_ACCOUNT');
    if (!input.name.trim()) throw new DomainValidationError('Account name is required', 'INVALID_LEDGER_ACCOUNT');
    if (!(LEDGER_ACCOUNT_TYPES as readonly string[]).includes(input.type)) {
      throw new DomainValidationError(`Invalid account type: ${input.type}`, 'INVALID_LEDGER_ACCOUNT_TYPE');
    }
    const scope = input.scope ?? 'TENANT';
    if (!(LEDGER_ACCOUNT_SCOPES as readonly string[]).includes(scope)) {
      throw new DomainValidationError(`Invalid account scope: ${scope}`, 'INVALID_LEDGER_ACCOUNT_SCOPE');
    }
    if (input.systemKey && scope !== 'PLATFORM') {
      throw new DomainValidationError('A system key can only identify a platform account', 'INVALID_LEDGER_ACCOUNT_SCOPE');
    }
    return new LedgerAccount(input.id, input.name.trim(), input.type, scope, input.systemKey);
  }
}
