import {
  GetApprovalWorkflowUseCase,
  StartWorkflowUseCase,
  SubmitApprovalDecisionUseCase,
} from './approval.use-cases.js';
import {
  AmountThresholdRuleEvaluator,
  CurrencyRuleEvaluator,
  MetadataFlagRuleEvaluator,
} from '../domain/approval-rules.js';
import { ApprovalDecision } from '../domain/workflow-instance.js';

const evaluatorProviders = [
  new AmountThresholdRuleEvaluator(),
  new CurrencyRuleEvaluator(),
  new MetadataFlagRuleEvaluator(),
];
const repository = {
  insert: vi.fn(),
  lock: vi.fn(),
  update: vi.fn(),
  append: vi.fn(),
};
const context = {
  tenantId: 'tenant-1',
  currency: 'USD',
  amountMinorUnits: 9007199254740993n,
};
const config = [
  {
    id: 'threshold',
    type: 'amount-threshold',
    parameters: { minorUnits: '9007199254740993', currency: 'USD' },
  },
  {
    id: 'currency',
    type: 'currency',
    tenantId: 'tenant-1',
    parameters: { currency: 'EUR' },
  },
  { id: 'manual', type: 'metadata-flag', parameters: { flag: 'review' } },
];

describe('approval policy', () => {
  it('uses exact minor units and creates a step for each match in configuration order', () => {
    const workflow = new StartWorkflowUseCase(
      repository,
      evaluatorProviders,
      config,
    );
    expect(workflow.plan({ ...context, metadata: { review: true } })).toEqual([
      { number: 1, ruleId: 'threshold' },
      { number: 2, ruleId: 'manual' },
    ]);
    expect(
      workflow.plan({
        ...context,
        amountMinorUnits: context.amountMinorUnits - 1n,
        metadata: { review: false },
      }),
    ).toEqual([]);
    expect(workflow.plan({ ...context, currency: 'EUR' })).toEqual([
      { number: 1, ruleId: 'currency' },
    ]);
    expect(
      workflow.plan({ ...context, currency: 'EUR', tenantId: 'tenant-2' }),
    ).toEqual([]);
  });

  it('fails startup on unknown rule types, duplicate IDs and invalid parameters', () => {
    const load = (rules: unknown) =>
      new StartWorkflowUseCase(repository, evaluatorProviders, rules);
    expect(() => load([{ id: 'unknown', type: 'absent' }])).toThrow(
      'Unknown evaluator',
    );
    expect(() => load([config[0], config[0]])).toThrow('IDs must be unique');
    expect(() =>
      load([
        { ...config[0], parameters: { minorUnits: 100, currency: 'USD' } },
      ]),
    ).toThrow('Invalid parameters for approval rule threshold');
  });

  it.each([
    [null, 'rules must be an array'],
    [[null], 'Expected a rule object'],
    [[{ ...config[0], tenantId: ' tenant-1' }], 'Invalid tenantId'],
    [[{ ...config[1], parameters: {} }], 'Currency rule requires a currency'],
    [
      [{ ...config[2], parameters: { flag: ' ' } }],
      'Metadata rule requires a flag',
    ],
  ])('rejects invalid configuration %j', (rules, message) => {
    expect(
      () => new StartWorkflowUseCase(repository, evaluatorProviders, rules),
    ).toThrow(message);
  });

  it('rejects duplicate evaluator types', () => {
    expect(
      () =>
        new StartWorkflowUseCase(
          repository,
          [new CurrencyRuleEvaluator(), new CurrencyRuleEvaluator()],
          [],
        ),
    ).toThrow('evaluator types must be unique');
  });

  it('does not persist a workflow when no rule matches', async () => {
    const insert = vi.fn();
    const append = vi.fn();
    const useCase = new StartWorkflowUseCase(
      { ...repository, insert, append },
      evaluatorProviders,
      [],
    );
    await useCase.execute(null, {
      orderId: 'order-1',
      tenantId: 'tenant-1',
      actorId: 'actor-1',
      steps: useCase.plan(context),
    });
    expect(insert).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });
});

describe('missing approval workflows', () => {
  it('reports a missing workflow for the requested tenant and order', async () => {
    const get = vi.fn().mockResolvedValue(undefined);
    await expect(
      new GetApprovalWorkflowUseCase({ get }).execute('tenant-1', 'order-1'),
    ).rejects.toThrow('Approval workflow not found');
    expect(get).toHaveBeenCalledWith('tenant-1', 'order-1');
  });

  it('does not write a decision or audit entry when the workflow is missing', async () => {
    const lock = vi.fn().mockResolvedValue(undefined);
    const update = vi.fn();
    const append = vi.fn();
    const useCase = new SubmitApprovalDecisionUseCase({
      ...repository,
      lock,
      update,
      append,
    });
    await expect(
      useCase.execute(null, {
        tenantId: 'tenant-1',
        orderId: 'order-1',
        actorId: 'actor-1',
        command: { step: 1, decision: ApprovalDecision.APPROVE, reason: 'Reviewed' },
      }),
    ).rejects.toThrow('Approval workflow not found');
    expect(lock).toHaveBeenCalledWith(null, 'tenant-1', 'order-1');
    expect(update).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });
});
