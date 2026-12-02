import {
  DomainConflictError,
  DomainValidationError,
} from '../../../shared/domain/domain-error.js';

export type WorkflowState = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
export type ApprovalDecision = 'APPROVE' | 'REJECT';

export interface ApprovalStep {
  readonly number: number;
  readonly ruleId: string;
}

export interface WorkflowInstance {
  readonly orderId: string;
  readonly tenantId: string;
  readonly state: WorkflowState;
  readonly steps: readonly ApprovalStep[];
  readonly currentStep: number | null;
}

export interface AuditEntry {
  readonly actorId: string;
  readonly action: 'START' | ApprovalDecision;
  readonly fromState: 'DRAFT' | WorkflowState;
  readonly toState: WorkflowState;
  readonly step: number | null;
  readonly reason: string;
  readonly timestamp: Date;
}

export interface ApprovalCommand {
  readonly step: number;
  readonly decision: ApprovalDecision;
  readonly reason: string;
}

export function parseApprovalCommand(input: unknown): ApprovalCommand {
  const { step, decision, reason } = (input ?? {}) as Partial<ApprovalCommand>;
  if (
    typeof step !== 'number' ||
    !Number.isSafeInteger(step) ||
    step < 1 ||
    (decision !== 'APPROVE' && decision !== 'REJECT') ||
    typeof reason !== 'string' ||
    !reason.trim() ||
    reason.length > 1000 ||
    reason.includes('\0')
  ) {
    throw new DomainValidationError(
      'Provide a positive step number, APPROVE or REJECT, and a reason of 1–1000 characters',
    );
  }
  return { step, decision, reason: reason.trim() };
}

export function decide(
  workflow: WorkflowInstance,
  command: ApprovalCommand,
): WorkflowInstance {
  if (workflow.state !== 'PENDING_APPROVAL') {
    throw new DomainConflictError('Approval workflow is already complete');
  }
  if (command.step !== workflow.currentStep) {
    throw new DomainConflictError(
      'Decision must target the current approval step',
    );
  }
  if (command.decision === 'REJECT')
    return { ...workflow, state: 'REJECTED', currentStep: null };
  if (command.step === workflow.steps.length)
    return { ...workflow, state: 'APPROVED', currentStep: null };
  return { ...workflow, currentStep: command.step + 1 };
}
