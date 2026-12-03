import { IDEMPOTENCY_KEY_HEADER } from '../../shared/infrastructure/idempotency/idempotency-header.js';
import {
  Body,
  Controller,
  type ExecutionContext,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Injectable,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { CurrentTenantId } from '../../shared/infrastructure/tenant/current-tenant.decorator.js';
import { TenantAuthGuard } from '../../shared/infrastructure/tenant/tenant-auth.guard.js';
import { USER_ROLE } from '../../shared/infrastructure/tenant/user-role.js';
import { GetApprovalWorkflowUseCase } from '../approval-workflow/application/approval.use-cases.js';
import { parseApprovalCommand } from '../approval-workflow/domain/workflow-instance.js';
import { FulfillmentSagaService } from './fulfillment-saga.service.js';

@Injectable()
class ApprovalAccessGuard {
  canActivate(context: ExecutionContext): boolean {
    const role = context.switchToHttp().getRequest<Request>().user?.role;
    if (
      role === USER_ROLE.APPROVER ||
      role === USER_ROLE.TENANT_ADMIN ||
      role === USER_ROLE.SUPER_ADMIN
    )
      return true;
    throw new ForbiddenException('Approval access is required');
  }
}

@Controller('approvals')
@UseGuards(TenantAuthGuard, ApprovalAccessGuard)
export class OrderApprovalsController {
  constructor(
    private readonly workflows: GetApprovalWorkflowUseCase,
    private readonly orders: FulfillmentSagaService,
  ) {}

  @Get(':id')
  get(
    @CurrentTenantId() tenantId: string,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
  ) {
    return this.workflows.execute(tenantId, id.toLowerCase());
  }

  @Post(':id/decisions')
  @HttpCode(HttpStatus.OK)
  decide(
    @CurrentTenantId() tenantId: string,
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Headers(IDEMPOTENCY_KEY_HEADER) key: string,
    @Body() body: unknown,
    @Req() request: Request,
  ) {
    if (!request.user) throw new UnauthorizedException();
    return this.orders.decideApproval(
      tenantId,
      id.toLowerCase(),
      request.user.id,
      parseApprovalCommand(body),
      key,
    );
  }
}
