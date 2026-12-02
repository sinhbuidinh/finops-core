import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../shared/infrastructure/database/database.module.js';
import {
  GetApprovalWorkflowUseCase,
  RULE_EVALUATORS,
  StartWorkflowUseCase,
  SubmitApprovalDecisionUseCase,
} from './application/approval.use-cases.js';
import {
  AmountThresholdRuleEvaluator,
  CurrencyRuleEvaluator,
  MetadataFlagRuleEvaluator,
  type ApprovalRuleEvaluator,
} from './domain/approval-rules.js';
import { PostgresApprovalRepository } from './infrastructure/postgres-approval.repository.js';

const evaluatorProviders = [
  AmountThresholdRuleEvaluator,
  CurrencyRuleEvaluator,
  MetadataFlagRuleEvaluator,
];

@Module({
  imports: [DatabaseModule],
  providers: [
    ...evaluatorProviders,
    {
      provide: RULE_EVALUATORS,
      inject: evaluatorProviders,
      useFactory: (...evaluators: ApprovalRuleEvaluator[]) => evaluators,
    },
    PostgresApprovalRepository,
    {
      provide: GetApprovalWorkflowUseCase,
      inject: [PostgresApprovalRepository],
      useFactory: (repository: PostgresApprovalRepository) =>
        new GetApprovalWorkflowUseCase(repository),
    },
    {
      provide: StartWorkflowUseCase,
      inject: [PostgresApprovalRepository, RULE_EVALUATORS],
      useFactory: (
        repository: PostgresApprovalRepository,
        evaluators: ApprovalRuleEvaluator[],
      ) => {
        let config: unknown;
        try {
          config = JSON.parse(process.env.APPROVAL_RULES_JSON ?? '[]');
        } catch {
          throw new Error('APPROVAL_RULES_JSON must contain valid JSON');
        }
        return new StartWorkflowUseCase(repository, evaluators, config);
      },
    },
    {
      provide: SubmitApprovalDecisionUseCase,
      inject: [PostgresApprovalRepository],
      useFactory: (repository: PostgresApprovalRepository) =>
        new SubmitApprovalDecisionUseCase(repository),
    },
  ],
  exports: [
    StartWorkflowUseCase,
    SubmitApprovalDecisionUseCase,
    GetApprovalWorkflowUseCase,
  ],
})
export class ApprovalWorkflowModule {}
