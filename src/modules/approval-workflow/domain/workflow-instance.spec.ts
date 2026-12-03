import {
  ApprovalDecision,
  WorkflowState,
  decide,
  parseApprovalCommand,
  type WorkflowInstance,
} from './workflow-instance.js';

const pending: WorkflowInstance = {
  tenantId: 'tenant-1',
  orderId: 'order-1',
  state: WorkflowState.PENDING_APPROVAL,
  steps: [
    { number: 1, ruleId: 'risk' },
    { number: 2, ruleId: 'amount' },
  ],
  currentStep: 1,
};
const approve = { step: 1, decision: ApprovalDecision.APPROVE, reason: 'Reviewed' } as const;

describe('approval decisions', () => {
  it.each([
    undefined,
    { ...approve, step: 0 },
    { ...approve, step: 1.5 },
    { ...approve, decision: 'SKIP' },
    { ...approve, reason: 123 },
    { ...approve, reason: ' ' },
    { ...approve, reason: 'a'.repeat(1001) },
    { ...approve, reason: 'invalid\0reason' },
  ])('rejects invalid commands', (input) => {
    expect(() => parseApprovalCommand(input)).toThrow(
      'Provide a positive step number',
    );
  });

  it('preserves the command and trims the audit reason', () => {
    expect(parseApprovalCommand({ ...approve, reason: ' Reviewed ' })).toEqual(
      approve,
    );
  });

  it('requires decisions in sequence and closes the workflow on final approval', () => {
    expect(() => decide(pending, { ...approve, step: 2 })).toThrow(
      'current approval step',
    );
    const intermediate = decide(pending, approve);
    expect(intermediate).toEqual({ ...pending, currentStep: 2 });
    const complete = decide(intermediate, { ...approve, step: 2 });
    expect(complete).toEqual({
      ...pending,
      state: WorkflowState.APPROVED,
      currentStep: null,
    });
    expect(() => decide(complete, approve)).toThrow('already complete');
  });

  it('ends the workflow on rejection even when another step remains', () => {
    expect(decide(pending, { ...approve, decision: ApprovalDecision.REJECT })).toEqual({
      ...pending,
      state: WorkflowState.REJECTED,
      currentStep: null,
    });
  });
});
