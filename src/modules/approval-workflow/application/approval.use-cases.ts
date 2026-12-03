import { DomainNotFoundError } from '../../../shared/domain/domain-error.js';
import {
  ruleObject,
  type ApprovalRuleContext,
  type ApprovalRuleEvaluator,
} from '../domain/approval-rules.js';
import {
  ApprovalAuditAction,
  WorkflowState,
  WORKFLOW_DRAFT_STATE,
  decide,
  type ApprovalCommand,
  type ApprovalStep,
  type AuditEntry,
  type WorkflowInstance,
} from '../domain/workflow-instance.js';

export const RULE_EVALUATORS = Symbol('RULE_EVALUATORS');

export interface ApprovalRepository<Transaction> {
  insert(tx: Transaction, workflow: WorkflowInstance): Promise<void>;
  lock(
    tx: Transaction,
    tenantId: string,
    orderId: string,
  ): Promise<WorkflowInstance | undefined>;
  update(tx: Transaction, workflow: WorkflowInstance): Promise<void>;
  append(
    tx: Transaction,
    orderId: string,
    entry: Omit<AuditEntry, 'timestamp'>,
  ): Promise<void>;
}

export class GetApprovalWorkflowUseCase {
  constructor(
    private readonly reader: {
      get(
        tenantId: string,
        orderId: string,
      ): Promise<
        (WorkflowInstance & { audit: readonly AuditEntry[] }) | undefined
      >;
    },
  ) {}

  async execute(tenantId: string, orderId: string) {
    const workflow = await this.reader.get(tenantId, orderId);
    if (!workflow) throw new DomainNotFoundError('Approval workflow not found');
    return workflow;
  }
}

export class StartWorkflowUseCase<Transaction> {
  private readonly rules: readonly {
    id: string;
    matches: (order: ApprovalRuleContext) => boolean;
  }[];

  constructor(
    private readonly repository: ApprovalRepository<Transaction>,
    evaluators: readonly ApprovalRuleEvaluator[],
    config: unknown,
  ) {
    const registry = new Map(
      evaluators.map((evaluator) => [evaluator.type, evaluator]),
    );
    if (registry.size !== evaluators.length)
      throw new Error('Approval evaluator types must be unique');
    const ids = new Set<string>();
    if (!Array.isArray(config))
      throw new Error('Approval rules must be an array');
    this.rules = config.map((value: unknown) => {
      const { id, type, tenantId, parameters } = ruleObject(value);
      if (
        typeof id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,80}$/.test(id) ||
        ids.has(id)
      ) {
        throw new Error(
          'Approval rule IDs must be unique and contain 1–80 letters, digits, underscores or hyphens',
        );
      }
      if (
        tenantId !== undefined &&
        (typeof tenantId !== 'string' ||
          !tenantId.trim() ||
          tenantId.trim() !== tenantId)
      ) {
        throw new Error(`Invalid tenantId for approval rule ${id}`);
      }
      const evaluator =
        typeof type === 'string' ? registry.get(type) : undefined;
      if (!evaluator)
        throw new Error(`Unknown evaluator for approval rule ${id}`);
      ids.add(id);
      let matches: (order: ApprovalRuleContext) => boolean;
      try {
        matches = evaluator.compile(parameters);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`Invalid parameters for approval rule ${id}: ${message}`, {
          cause,
        });
      }
      return {
        id,
        matches: (order: ApprovalRuleContext) =>
          (tenantId === undefined || order.tenantId === tenantId) &&
          matches(order),
      };
    });
  }

  plan(order: ApprovalRuleContext): ApprovalStep[] {
    return this.rules
      .filter((rule) => rule.matches(order))
      .map((rule, index) => ({ number: index + 1, ruleId: rule.id }));
  }

  async execute(
    tx: Transaction,
    input: {
      orderId: string;
      tenantId: string;
      actorId: string;
      steps: readonly ApprovalStep[];
    },
  ): Promise<void> {
    if (input.steps.length === 0) return;
    const workflow: WorkflowInstance = {
      orderId: input.orderId,
      tenantId: input.tenantId,
      state: WorkflowState.PENDING_APPROVAL,
      steps: input.steps,
      currentStep: 1,
    };
    await this.repository.insert(tx, workflow);
    await this.repository.append(tx, workflow.orderId, {
      actorId: input.actorId,
      action: ApprovalAuditAction.START,
      fromState: WORKFLOW_DRAFT_STATE,
      toState: workflow.state,
      step: null,
      reason: 'Order matched approval rules',
    });
  }
}

export class SubmitApprovalDecisionUseCase<Transaction> {
  constructor(private readonly repository: ApprovalRepository<Transaction>) {}

  async execute(
    tx: Transaction,
    input: {
      tenantId: string;
      orderId: string;
      actorId: string;
      command: ApprovalCommand;
    },
  ): Promise<WorkflowInstance> {
    const workflow = await this.repository.lock(
      tx,
      input.tenantId,
      input.orderId,
    );
    if (!workflow) throw new DomainNotFoundError('Approval workflow not found');
    const next = decide(workflow, input.command);
    await this.repository.update(tx, next);
    await this.repository.append(tx, next.orderId, {
      actorId: input.actorId,
      action: input.command.decision,
      fromState: workflow.state,
      toState: next.state,
      step: input.command.step,
      reason: input.command.reason,
    });
    return next;
  }
}
