import type { JournalEntryInput } from '../domain/journal-entry.js';
import { JournalEntry } from '../domain/journal-entry.js';
import type { LedgerEntryRepositoryPort, LedgerIdempotencyContext, WalletPaymentAuthorization } from './ledger-entry-repository.port.js';

export class PostJournalEntryUseCase {
  constructor(private readonly entries: LedgerEntryRepositoryPort) {}

  async execute(input: JournalEntryInput, idempotency?: LedgerIdempotencyContext, tenantId?: string, walletPayment?: WalletPaymentAuthorization): Promise<JournalEntry> {
    const entry = JournalEntry.create(input);
    return walletPayment
      ? this.entries.save(entry, idempotency, tenantId, walletPayment)
      : this.entries.save(entry, idempotency, tenantId);
  }
}
