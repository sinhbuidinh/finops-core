import { BadRequestException } from '@nestjs/common';
import { JOURNAL_SIDES } from './domain/journal-entry.js';
import { LedgerController } from './ledger.controller.js';

describe('LedgerController', () => {
  function setup() {
    const ledger = {
      post: vi.fn().mockResolvedValue({ id: 'entry-1' }),
      createWallet: vi.fn().mockResolvedValue({ walletId: 'wallet-1', tenantId: 'tenant-1' }),
      findWallet: vi.fn().mockResolvedValue({ walletId: 'wallet-1', ledgerAccountId: 'wallet-account:wallet-1' }),
      findWalletForBalance: vi.fn().mockResolvedValue({ walletId: 'wallet-1', ledgerAccountId: 'wallet-account:wallet-1' }),
      reverse: vi.fn().mockResolvedValue({ id: 'entry-2' }),
      getBalance: vi.fn().mockResolvedValue([]),
      getHistory: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    };
    return { controller: new LedgerController(ledger as never), ledger };
  }

  const validEntry = {
    id: 'entry-1',
    description: 'Sale',
    lines: [
      { accountId: 'cash', side: JOURNAL_SIDES.DEBIT, amount: { minorUnits: '10', currency: 'USD' } },
      { accountId: 'revenue', side: JOURNAL_SIDES.CREDIT, amount: { minorUnits: '10', currency: 'USD' } },
    ],
  };

  it('parses and posts an entry with a required idempotency key', async () => {
    const { controller, ledger } = setup();
    await controller.postEntry('tenant-1', { ...validEntry, reference: { type: 'order', id: 'order-1' } }, ' key-1 ', { user: { role: 'finance_manager' } } as never);
    const [input, key] = ledger.post.mock.calls[0]!;
    expect(key).toBe('key-1');
    expect(input.lines[0].amount.minorUnits).toBe(10n);
    expect(ledger.post).toHaveBeenCalledOnce();
    expect(input.reference).toEqual({ type: 'order', id: 'order-1' });
  });

  it('rejects invalid request bodies, line fields, amounts, and idempotency keys', () => {
    const { controller } = setup();
    const finance = { user: { role: 'finance_manager' } } as never;
    expect(() => controller.postEntry('tenant-1', null, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', {}, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', { ...validEntry, reference: null }, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', { ...validEntry, reference: { type: 1, id: 'order-1' } }, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', { ...validEntry, reference: { type: 'order', id: null } }, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', { ...validEntry, lines: [null] }, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', { ...validEntry, lines: [{ ...validEntry.lines[0], side: 'OTHER' }] }, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', { ...validEntry, lines: [{ ...validEntry.lines[0], amount: { minorUnits: 1, currency: 'USD' } }] }, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', { ...validEntry, lines: [{ ...validEntry.lines[0], accountId: 1 }] }, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', { ...validEntry, lines: [{ ...validEntry.lines[0], memo: 1 }] }, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', { ...validEntry, lines: [{ ...validEntry.lines[0], amount: null }] }, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', { ...validEntry, lines: [{ ...validEntry.lines[0], amount: { minorUnits: '1.5', currency: 'USD' } }] }, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', { ...validEntry, lines: [{ ...validEntry.lines[0], amount: { minorUnits: '1', currency: 1 } }] }, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', { ...validEntry, lines: [{ ...validEntry.lines[0], memo: 1 }] }, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', validEntry, undefined, finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', validEntry, 'x'.repeat(201), finance)).toThrow(BadRequestException);
    expect(() => controller.postEntry('tenant-1', validEntry, 'key', { user: { role: 'operator' } } as never)).toThrow('Direct journal posting requires a finance role');
  });

  it('validates and delegates reversal and read requests', async () => {
    const { controller, ledger } = setup();
    const finance = { user: { role: 'finance_manager' } } as never;
    expect(() => controller.reverseEntry('tenant-1', 'entry-1', null, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.reverseEntry('tenant-1', 'entry-1', {}, 'key', finance)).toThrow(BadRequestException);
    expect(() => controller.reverseEntry('tenant-1', 'entry-1', { reversalEntryId: ' ' }, 'key', finance)).toThrow(BadRequestException);
    await controller.reverseEntry('tenant-1', 'entry-1', { reversalEntryId: 'entry-2' }, 'key', finance);
    await controller.getBalance('tenant-1', 'cash', { user: { role: 'finance_manager' } } as never);
    await controller.getHistory('tenant-1', 'cursor', '10');
    expect(ledger.reverse).toHaveBeenCalledWith('entry-1', 'entry-2', 'key', 'tenant-1');
    expect(ledger.getBalance).toHaveBeenCalledWith('cash', 'tenant-1');
    expect(ledger.getHistory).toHaveBeenCalledWith('cursor', '10', 'tenant-1');
  });

  it('validates wallet creation and returns a wallet balance for the tenant', async () => {
    const { controller, ledger } = setup();
    expect(() => controller.createWallet('tenant-1', null)).toThrow(BadRequestException);
    expect(() => controller.createWallet('tenant-1', { name: '' })).toThrow(BadRequestException);

    const ownerRequest = { user: { id: 'user-1', role: 'operator' } } as never;
    await controller.createWallet('tenant-1', { walletId: 'caller-value', name: ' Main ' }, ownerRequest);
    expect(ledger.createWallet).toHaveBeenCalledWith('tenant-1', 'Main', 'user-1');
    expect(() => controller.createWallet('tenant-1', { name: 'Main' })).toThrow('Authenticated user is required');
    await controller.getWalletBalance('tenant-1', 'wallet-1', ownerRequest);
    expect(ledger.findWalletForBalance).toHaveBeenCalledWith('wallet-1', 'tenant-1', 'user-1', false);
    expect(ledger.getBalance).toHaveBeenCalledWith('wallet-account:wallet-1', 'tenant-1');
    for (const role of ['finance_manager', 'tenant_admin', 'super_admin']) {
      await controller.getWalletBalance('tenant-1', 'wallet-1', { user: { id: `user-${role}`, role } } as never);
      expect(ledger.findWalletForBalance).toHaveBeenLastCalledWith('wallet-1', 'tenant-1', `user-${role}`, true);
    }
    await expect(controller.getWalletBalance('tenant-1', 'wallet-1')).rejects.toThrow('Authenticated user is required to view a wallet');

    ledger.findWalletForBalance.mockResolvedValueOnce(null);
    await expect(controller.getWalletBalance('tenant-1', 'wallet-1', { user: { id: 'other-user', role: 'operator' } } as never))
      .rejects.toThrow('Wallet not found');
    expect(ledger.findWalletForBalance).toHaveBeenLastCalledWith('wallet-1', 'tenant-1', 'other-user', false);
    ledger.findWalletForBalance.mockResolvedValueOnce(null);
    await expect(controller.getWalletBalance('tenant-1', 'missing', ownerRequest)).rejects.toThrow('Wallet not found');
    expect(() => controller.getBalance('tenant-1', 'cash', { user: { role: 'operator' } } as never)).toThrow('Ledger account balance lookup requires a finance role');
    expect(() => controller.reverseEntry('tenant-1', 'entry-1', { reversalEntryId: 'entry-2' }, 'key', { user: { role: 'operator' } } as never)).toThrow('Journal reversal requires a finance role');
  });
});
