import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { DomainValidationError } from '../../shared/domain/domain-error.js';
import { PostJournalEntryUseCase } from './application/post-journal-entry.use-case.js';
import { ReverseJournalEntryUseCase } from './application/reverse-journal-entry.use-case.js';
import type { JournalEntryInput } from './domain/journal-entry.js';
import type { LedgerIdempotencyContext } from './application/ledger-entry-repository.port.js';
import { JournalEntry } from './domain/journal-entry.js';
import { PLATFORM_ACCOUNT_KEYS } from './domain/ledger-account.js';
import { Money } from '../../shared/domain/money.js';
import { NotFoundException } from '@nestjs/common';
import { PostgresLedgerEntryRepository } from './infrastructure/postgres-ledger-entry.repository.js';

@Injectable()
export class LedgerService {
  constructor(
    private readonly postEntry: PostJournalEntryUseCase,
    private readonly reverseEntry: ReverseJournalEntryUseCase,
    private readonly entries: PostgresLedgerEntryRepository,
  ) {}

  post(input: JournalEntryInput, key: string, tenantId?: string) {
    return this.postEntry.execute(input, this.idempotency('ledger:post', key, { tenantId, input }, tenantId), tenantId);
  }

  async createWallet(tenantId: string, name: string, ownerUserId: string) {
    const wallet = await this.entries.createWallet({ tenantId, name, ownerUserId });
    return { walletId: wallet.walletId, tenantId };
  }

  findWallet(walletId: string, tenantId: string) { return this.entries.findWallet(walletId, tenantId); }

  findWalletForBalance(walletId: string, tenantId: string, userId: string, tenantWideAccess: boolean) {
    return this.entries.findWalletForBalance(walletId, tenantId, userId, tenantWideAccess);
  }

  async requireWalletOwner(walletId: string, tenantId: string, actorUserId?: string) {
    const wallet = actorUserId && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(walletId)
      ? await this.entries.findWalletForBalance(walletId, tenantId, actorUserId, false)
      : null;
    if (!wallet) throw new NotFoundException('Wallet not found');
    return wallet;
  }

  authorizeOrderPayment(client: PoolClient, input: {
    orderId: string; tenantId: string; actorUserId: string; walletId: string; accountId: string;
    amount: { minorUnits: string; currency: string };
  }) {
    const amount = Money.fromMinorUnits(BigInt(input.amount.minorUnits), input.amount.currency);
    if (amount.minorUnits <= 0n || amount.minorUnits > 9223372036854775807n) {
      throw new DomainValidationError('Payment amount must be positive and fit in a journal line', 'INVALID_JOURNAL_AMOUNT');
    }
    return this.entries.authorizeOrderPayment(client, input.orderId, input, amount, input.tenantId);
  }

  async postWalletPayment(input: { tenantId: string; actorUserId?: string; holdOrderId?: string; walletId: string; entryId: string; description: string; postedAt?: string; amount: { minorUnits: string; currency: string } }, key: string) {
    const wallet = await this.entries.findWallet(input.walletId, input.tenantId);
    if (!wallet) throw new NotFoundException('Wallet not found');
    const clearingAccountId = await this.entries.findPlatformAccountId(PLATFORM_ACCOUNT_KEYS.ORDER_CLEARING);
    const entry = JournalEntry.create({
      id: input.entryId, description: input.description,
      reference: { type: 'payment', id: input.entryId },
      postedAt: input.postedAt ? new Date(input.postedAt) : undefined,
      lines: [
        { accountId: clearingAccountId, side: 'DEBIT', amount: Money.fromMinorUnits(BigInt(input.amount.minorUnits), input.amount.currency) },
        { accountId: wallet.ledgerAccountId, side: 'CREDIT', amount: Money.fromMinorUnits(BigInt(input.amount.minorUnits), input.amount.currency) },
      ],
    });
    const idempotency = this.idempotency('ledger:post', key, {
      tenantId: input.tenantId, entry, ...(input.holdOrderId ? { holdOrderId: input.holdOrderId } : {}),
    }, input.tenantId);
    return this.postEntry.execute(entry, idempotency, input.tenantId, {
      walletId: input.walletId, accountId: wallet.ledgerAccountId, actorUserId: input.actorUserId,
      ...(input.holdOrderId ? { holdOrderId: input.holdOrderId } : {}),
    });
  }

  reverse(originalEntryId: string, reversalEntryId: string, key: string, tenantId?: string) {
    const request = { originalEntryId, reversalEntryId };
    return this.reverseEntry.execute({
      ...request,
      tenantId,
      idempotency: this.idempotency('ledger:reverse', key, { tenantId, request }, tenantId),
    });
  }

  getBalance(accountId: string, tenantId: string) {
    return this.entries.getBalance(accountId, tenantId);
  }

  async getHistory(cursor: string | undefined, requestedLimit: string | undefined, tenantId: string) {
    const limit = requestedLimit === undefined ? 50 : Number(requestedLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new DomainValidationError('limit must be an integer between 1 and 100', 'INVALID_PAGE_SIZE');
    }
    const after = cursor ? decodeCursor(cursor) : undefined;
    const entries = await this.entries.getHistory({ after, limit: limit + 1, tenantId });
    const hasMore = entries.length > limit;
    const items = entries.slice(0, limit);
    return {
      items,
      nextCursor: hasMore && items.length ? encodeCursor(items[items.length - 1]!) : null,
    };
  }

  private idempotency(scope: string, key: string, payload: unknown, tenantId?: string): LedgerIdempotencyContext {
    const fingerprint = createHash('sha256').update(stableJson(payload)).digest('hex');
    return { scope: tenantId ? scope + ':tenant:' + tenantId : scope, key, fingerprint };
  }
}

function stableJson(value: unknown): string {
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function encodeCursor(entry: { readonly id: string; readonly postedAt: Date }): string {
  return Buffer.from(JSON.stringify({ id: entry.id, postedAt: entry.postedAt.toISOString() })).toString('base64url');
}

function decodeCursor(cursor: string): { id: string; postedAt: Date } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { id?: unknown; postedAt?: unknown };
    const postedAt = new Date(String(parsed.postedAt));
    if (typeof parsed.id !== 'string' || !parsed.id || Number.isNaN(postedAt.getTime())) throw new Error();
    return { id: parsed.id, postedAt };
  } catch {
    throw new DomainValidationError('Invalid journal history cursor', 'INVALID_JOURNAL_CURSOR');
  }
}
