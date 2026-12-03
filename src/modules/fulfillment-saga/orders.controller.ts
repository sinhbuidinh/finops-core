import { IDEMPOTENCY_KEY_HEADER } from '../../shared/infrastructure/idempotency/idempotency-header.js';
import { QuotaGuard, RequireQuota } from '../tenant-quota/presentation/quota.guard.js';
import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, Post, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { FulfillmentSagaService } from './fulfillment-saga.service.js';
import type { FulfillmentContext } from './application/saga-steps.js';
import { CurrentTenantId } from '../../shared/infrastructure/tenant/current-tenant.decorator.js';
import { TenantAuthGuard } from '../../shared/infrastructure/tenant/tenant-auth.guard.js';

@Controller('orders')
@UseGuards(TenantAuthGuard, QuotaGuard)
@RequireQuota()
export class OrdersController {
  constructor(private readonly orders: FulfillmentSagaService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  create(@CurrentTenantId() tenantId: string, @Headers(IDEMPOTENCY_KEY_HEADER) key: string, @Body() body: {
    inventoryItemId: string;
    quantity: number;
    payment: FulfillmentContext['payment'];
    metadata?: Record<string, boolean>;
  }, @Req() request: Request) {
    if (!request.user) throw new UnauthorizedException();
    const { inventoryItemId, quantity, payment, metadata } = body ?? {};
    return this.orders.createOrder({ inventoryItemId, quantity, payment, tenantId, ...(metadata === undefined ? {} : { metadata }) }, key, request.user.id);
  }

  @Get(':id')
  get(@CurrentTenantId() tenantId: string, @Param('id') id: string) { return this.orders.getOrder(tenantId, id); }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(@CurrentTenantId() tenantId: string, @Param('id') id: string, @Headers(IDEMPOTENCY_KEY_HEADER) key: string) {
    return this.orders.cancelOrder(tenantId, id, key);
  }
}
