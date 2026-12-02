import { TenantQuotaModule } from '../../../modules/tenant-quota/tenant-quota.module.js';
import { TenantPlansController } from '../../../modules/tenant-quota/presentation/tenant-plans.controller.js';
import { Global, MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { OrdersController } from '../../../modules/fulfillment-saga/orders.controller.js';
import { OrderApprovalsController } from '../../../modules/fulfillment-saga/order-approvals.controller.js';
import { InventoryController } from '../../../modules/inventory/inventory.controller.js';
import { TenantAuthGuard } from './tenant-auth.guard.js';
import { TenantContextMiddleware } from './tenant-context.middleware.js';
import { TenantContext } from './tenant-context.js';
import { AuthController } from './auth.controller.js';
import { LoginService } from './login.service.js';
import { AuthUserRepository } from './auth-user.repository.js';
import { UserManagementService } from './user-management.service.js';
import { SuperAdminGuard } from './super-admin.guard.js';
import { TenantAdminGuard } from './tenant-admin.guard.js';
import { LedgerController } from '../../../modules/ledger/ledger.controller.js';

@Global()
@Module({
  imports: [TenantQuotaModule],
  controllers: [AuthController, TenantPlansController],
  providers: [TenantContext, TenantAuthGuard, TenantContextMiddleware, AuthUserRepository, LoginService, UserManagementService, SuperAdminGuard, TenantAdminGuard],
  exports: [TenantContext, TenantAuthGuard, AuthUserRepository],
})
export class TenantModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(TenantContextMiddleware).forRoutes(InventoryController, OrdersController, OrderApprovalsController, LedgerController);
  }
}
