import { DomainValidationError } from '../../../shared/domain/domain-error.js';
import { LEDGER_ACCOUNT_SCOPES, LEDGER_ACCOUNT_TYPES, PLATFORM_ACCOUNT_KEYS, LedgerAccount } from './ledger-account.js';
import * as ledgerDomain from './index.js';

describe('LedgerAccount', () => {
  it('creates accounts for every supported type', () => {
    for (const type of LEDGER_ACCOUNT_TYPES) {
      expect(LedgerAccount.create({ id: `account-${type}`, name: ' Cash ', type })).toMatchObject({
        id: `account-${type}`,
        name: 'Cash',
        type,
      });
    }
  });

  it('rejects missing identifiers or names and unsupported account types', () => {
    expect(() => LedgerAccount.create({ id: ' ', name: 'Cash', type: 'ASSET' })).toThrow(DomainValidationError);
    expect(() => LedgerAccount.create({ id: 'cash', name: ' ', type: 'ASSET' })).toThrow(DomainValidationError);
    expect(() => LedgerAccount.create({ id: 'cash', name: 'Cash', type: 'OTHER' as never })).toThrow(DomainValidationError);
  });

  it('supports tenant and platform account scopes and rejects invalid scope/key combinations', () => {
    expect(LEDGER_ACCOUNT_SCOPES).toContain('PLATFORM');
    expect(PLATFORM_ACCOUNT_KEYS.ORDER_CLEARING).toBe('ORDER_CLEARING');
    expect(ledgerDomain.LedgerAccount).toBe(LedgerAccount);
    expect(LedgerAccount.create({ id: 'platform', name: ' Clearing ', type: 'ASSET', scope: 'PLATFORM', systemKey: PLATFORM_ACCOUNT_KEYS.ORDER_CLEARING }))
      .toMatchObject({ scope: 'PLATFORM', systemKey: 'ORDER_CLEARING', name: 'Clearing' });
    expect(() => LedgerAccount.create({ id: 'x', name: 'x', type: 'ASSET', scope: 'OTHER' as never })).toThrow('Invalid account scope');
    expect(() => LedgerAccount.create({ id: 'x', name: 'x', type: 'ASSET', systemKey: PLATFORM_ACCOUNT_KEYS.ORDER_CLEARING })).toThrow('only identify a platform account');
  });
});
