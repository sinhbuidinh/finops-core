import {
  DomainConflictError,
  DomainValidationError,
} from '../../../shared/domain/domain-error.js';

const MAX_APPROVAL_REASON_LENGTH = 1_000;

export const WorkflowState = {
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
} as const;
export type WorkflowState = (typeof WorkflowState)[keyof typeof WorkflowState];

export const ApprovalDecision = {
  APPROVE: 'APPROVE',
  REJECT: 'REJECT',
} as const;
export type ApprovalDecision = (typeof ApprovalDecision)[keyof typeof ApprovalDecision];

export const ApprovalAuditAction = {
  START: 'START',
  ...ApprovalDecision,
} as const;
export type ApprovalAuditAction = (typeof ApprovalAuditAction)[keyof typeof ApprovalAuditAction];

export const WORKFLOW_DRAFT_STATE = 'DRAFT';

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
  readonly action: ApprovalAuditAction;
  readonly fromState: typeof WORKFLOW_DRAFT_STATE | WorkflowState;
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
    (decision !== ApprovalDecision.APPROVE && decision !== ApprovalDecision.REJECT) ||
    typeof reason !== 'string' ||
    !reason.trim() ||
    reason.length > MAX_APPROVAL_REASON_LENGTH ||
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
  if (workflow.state !== WorkflowState.PENDING_APPROVAL) {
    throw new DomainConflictError('Approval workflow is already complete');
  }
  if (command.step !== workflow.currentStep) {
    throw new DomainConflictError(
      'Decision must target the current approval step',
    );
  }
  if (command.decision === ApprovalDecision.REJECT)
    return { ...workflow, state: WorkflowState.REJECTED, currentStep: null };
  if (command.step === workflow.steps.length)
    return { ...workflow, state: WorkflowState.APPROVED, currentStep: null };
  return { ...workflow, currentStep: command.step + 1 };
}
