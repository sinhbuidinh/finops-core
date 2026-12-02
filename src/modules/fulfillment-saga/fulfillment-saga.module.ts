import { TenantQuotaModule } from '../tenant-quota/tenant-quota.module.js';
import { Module } from '@nestjs/common';
import { InventoryModule } from '../inventory/inventory.module.js';
import { LedgerModule } from '../ledger/ledger.module.js';
import { DatabaseModule } from '../../shared/infrastructure/database/database.module.js';
import { FulfillmentSaga } from './application/fulfillment-saga.js';
import { LEDGER_POSTING_PORT } from './application/ledger-posting.port.js';
import { ReserveInventoryStep, SettleLedgerPaymentStep } from './application/saga-steps.js';
import { FulfillmentSagaService } from './fulfillment-saga.service.js';
import { LedgerPostingAdapter } from './infrastructure/ledger-posting.adapter.js';
import { FulfillmentSagaWorker } from './infrastructure/fulfillment-saga.worker.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { IdempotencyModule } from '../../shared/infrastructure/idempotency/idempotency.module.js';
import { OrdersController } from './orders.controller.js';
import { ApprovalWorkflowModule } from '../approval-workflow/approval-workflow.module.js';
import { OrderApprovalsController } from './order-approvals.controller.js';

@Module({
  imports: [TenantQuotaModule, DatabaseModule, InventoryModule, LedgerModule, IdempotencyModule, ApprovalWorkflowModule],
  controllers: [OrdersController, OrderApprovalsController],
  providers: [
    LedgerPostingAdapter,
    { provide: LEDGER_POSTING_PORT, useExisting: LedgerPostingAdapter },
    {
      provide: FulfillmentSaga,
      useFactory: (inventory: InventoryService, ledger: LedgerPostingAdapter) =>
        new FulfillmentSaga([new ReserveInventoryStep(inventory), new SettleLedgerPaymentStep(ledger)]),
      inject: [InventoryService, LEDGER_POSTING_PORT],
    },
    FulfillmentSagaService,
    FulfillmentSagaWorker,
  ],
  exports: [FulfillmentSagaService, FulfillmentSaga, LEDGER_POSTING_PORT],
})
export class FulfillmentSagaModule {}
