import { Test } from '@nestjs/testing';
import { POSTGRES_POOL } from '../../shared/infrastructure/database/database.module.js';
import { ApprovalWorkflowModule } from './approval-workflow.module.js';

it('fails startup with a clear error when approval rules contain invalid JSON', async () => {
  vi.stubEnv('APPROVAL_RULES_JSON', '{');
  try {
    await expect(
      Test.createTestingModule({ imports: [ApprovalWorkflowModule] })
        .overrideProvider(POSTGRES_POOL)
        .useValue({})
        .compile(),
    ).rejects.toThrow('APPROVAL_RULES_JSON must contain valid JSON');
  } finally {
    vi.unstubAllEnvs();
  }
});
