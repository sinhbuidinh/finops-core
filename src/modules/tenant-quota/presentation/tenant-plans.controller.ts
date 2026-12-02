import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { SuperAdminGuard } from '../../../shared/infrastructure/tenant/super-admin.guard.js';
import {
  SUBSCRIPTION_PLANS,
  type SubscriptionPlan,
} from '../domain/quota-policy.js';
import {
  TENANT_ADMIN,
  type TenantAdminPort,
} from '../application/quota.ports.js';
import { QuotaGuard, RequireQuota } from './quota.guard.js';

@Controller('admin/tenants')
@UseGuards(SuperAdminGuard, QuotaGuard)
@RequireQuota('platform')
export class TenantPlansController {
  constructor(
    @Inject(TENANT_ADMIN) private readonly tenants: TenantAdminPort,
  ) {}

  @Post()
  async create(@Body() body: { id?: unknown; plan?: unknown }) {
    if (
      typeof body?.id !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(body.id)
    ) {
      throw new BadRequestException('A valid tenant ID is required');
    }
    const tenant = await this.tenants.createTenant(
      body.id,
      parsePlan(body.plan === undefined ? 'STARTER' : body.plan),
    );
    if (!tenant) throw new ConflictException('Tenant already exists');
    return tenant;
  }

  @Patch(':tenantId/plan')
  async switchPlan(
    @Param('tenantId') id: string,
    @Body() body: { plan?: unknown },
  ) {
    const tenant = await this.tenants.switchPlan(id, parsePlan(body?.plan));
    if (!tenant) throw new NotFoundException('Tenant not found');
    return tenant;
  }
}

function parsePlan(value: unknown): SubscriptionPlan {
  const plan = SUBSCRIPTION_PLANS.find((candidate) => candidate === value);
  if (!plan)
    throw new BadRequestException(
      `Plan must be one of ${SUBSCRIPTION_PLANS.join(', ')}`,
    );
  return plan;
}
