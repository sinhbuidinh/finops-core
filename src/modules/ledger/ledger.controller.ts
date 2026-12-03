import { IDEMPOTENCY_KEY_HEADER } from '../../shared/infrastructure/idempotency/idempotency-header.js';
import { QuotaGuard, RequireQuota } from '../tenant-quota/presentation/quota.guard.js';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { CurrentTenantId } from '../../shared/infrastructure/tenant/current-tenant.decorator.js';
import { TenantAuthGuard } from '../../shared/infrastructure/tenant/tenant-auth.guard.js';
import { Money } from '../../shared/domain/money.js';
import { JOURNAL_SIDES, type JournalEntryInput, type JournalLine } from './domain/journal-entry.js';
import { LedgerService } from './ledger.service.js';
import type { Request } from 'express';

@Controller('ledger')
@UseGuards(TenantAuthGuard, QuotaGuard)
@RequireQuota()
export class LedgerController {
  constructor(private readonly ledger: LedgerService) {}

  @Post('entries')
  postEntry(@CurrentTenantId() tenantId: string, @Body() body: unknown, @Headers(IDEMPOTENCY_KEY_HEADER) key?: string, @Req() request?: Request) {
    requireFinanceRole(request, 'Direct journal posting');
    return this.ledger.post(parseEntry(body), requireIdempotencyKey(key), tenantId);
  }

  @Post('wallets')
  @HttpCode(HttpStatus.CREATED)
  createWallet(@CurrentTenantId() tenantId: string, @Body() body: unknown, @Req() request?: Request) {
    const input = asRecord(body);
    if (typeof input.name !== 'string' || !input.name.trim()) throw new BadRequestException('name is required');
    if (!request?.user?.id) throw new ForbiddenException('Authenticated user is required to own a wallet');
    return this.ledger.createWallet(tenantId, input.name.trim(), request.user.id);
  }

  @Get('wallets/:walletId/balance')
  async getWalletBalance(@CurrentTenantId() tenantId: string, @Param('walletId') walletId: string, @Req() request?: Request) {
    if (!request?.user?.id) throw new ForbiddenException('Authenticated user is required to view a wallet');
    const tenantWideAccess = ['finance_manager', 'tenant_admin', 'super_admin'].includes(request.user.role);
    const wallet = await this.ledger.findWalletForBalance(walletId, tenantId, request.user.id, tenantWideAccess);
    if (!wallet) throw new NotFoundException('Wallet not found');
    return this.ledger.getBalance(wallet.ledgerAccountId, tenantId);
  }

  @Post('entries/:entryId/reversals')
  reverseEntry(
    @CurrentTenantId() tenantId: string,
    @Param('entryId') entryId: string,
    @Body() body: unknown,
    @Headers(IDEMPOTENCY_KEY_HEADER) key?: string,
    @Req() request?: Request,
  ) {
    requireFinanceRole(request, 'Journal reversal');
    const parsed = asRecord(body);
    if (typeof parsed.reversalEntryId !== 'string' || !parsed.reversalEntryId.trim()) {
      throw new BadRequestException('reversalEntryId is required');
    }
    return this.ledger.reverse(entryId, parsed.reversalEntryId, requireIdempotencyKey(key), tenantId);
  }

  @Get('accounts/:accountId/balance')
  getBalance(@CurrentTenantId() tenantId: string, @Param('accountId') accountId: string, @Req() request?: Request) {
    requireFinanceRole(request, 'Ledger account balance lookup');
    return this.ledger.getBalance(accountId, tenantId);
  }

  @Get('entries')
  getHistory(@CurrentTenantId() tenantId: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    return this.ledger.getHistory(cursor, limit, tenantId);
  }
}

function requireFinanceRole(request: Request | undefined, action: string): void {
  if (!['finance_manager', 'tenant_admin', 'super_admin'].includes(request?.user?.role ?? '')) {
    throw new ForbiddenException(`${action} requires a finance role`);
  }
}

function requireIdempotencyKey(key: string | undefined): string {
  if (!key?.trim() || key.length > 200) throw new BadRequestException('A valid Idempotency-Key header is required');
  return key.trim();
}

function parseEntry(body: unknown): JournalEntryInput {
  const input = asRecord(body);
  if (typeof input.id !== 'string' || typeof input.description !== 'string' || !Array.isArray(input.lines)) {
    throw new BadRequestException('id, description, and lines are required');
  }
  let reference: JournalEntryInput['reference'];
  if (input.reference !== undefined) {
    const parsed = asRecord(input.reference);
    if (typeof parsed.type !== 'string' || typeof parsed.id !== 'string') {
      throw new BadRequestException('reference requires type and id strings');
    }
    reference = { type: parsed.type, id: parsed.id };
  }
  const lines: JournalLine[] = input.lines.map((value) => {
    const line = asRecord(value);
    const amount = asRecord(line.amount);
    if (typeof line.accountId !== 'string' ||
        (line.side !== JOURNAL_SIDES.DEBIT && line.side !== JOURNAL_SIDES.CREDIT) ||
        typeof amount.minorUnits !== 'string' || !/^-?\d+$/.test(amount.minorUnits) ||
        typeof amount.currency !== 'string' ||
        (line.memo !== undefined && typeof line.memo !== 'string')) {
      throw new BadRequestException('Each line requires accountId, side, amount { minorUnits, currency }, and optional memo');
    }
    return {
      accountId: line.accountId,
      side: line.side,
      amount: Money.fromMinorUnits(BigInt(amount.minorUnits), amount.currency),
      memo: line.memo as string | undefined,
    };
  });
  return { id: input.id, description: input.description, lines, reference };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('Expected a JSON object');
  return value as Record<string, unknown>;
}
