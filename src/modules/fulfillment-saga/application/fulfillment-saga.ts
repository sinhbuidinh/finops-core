import { performance } from 'node:perf_hooks';
import {
  StructuredLogger,
  errorType,
} from '../../../common/structured-logger.js';
import type { FulfillmentContext } from './saga-steps.js';
import type { SagaStep } from './saga-step.js';

export class FulfillmentSaga {
  private readonly logger = new StructuredLogger();

  constructor(
    private readonly steps: readonly SagaStep<FulfillmentContext>[],
  ) {}

  async execute(context: FulfillmentContext): Promise<void> {
    const completed: { step: SagaStep<FulfillmentContext>; result: unknown }[] =
      [];
    try {
      for (const step of this.steps) {
        const result = await this.runStep(context, step.name, () =>
          step.execute(context),
        );
        completed.push({ step, result });
      }
    } catch (cause) {
      const compensationErrors: unknown[] = [];
      for (const item of completed.reverse()) {
        try {
          await this.runStep(
            context,
            'compensate',
            () => item.step.compensate(context, item.result),
            item.step.name,
          );
        } catch (error) {
          compensationErrors.push(error);
        }
      }
      if (compensationErrors.length)
        throw new AggregateError(
          [cause, ...compensationErrors],
          'Saga failed and one or more compensations failed',
        );
      throw cause;
    }
  }

  private async runStep<T>(
    context: FulfillmentContext,
    action: string,
    run: () => Promise<T>,
    step = action,
  ): Promise<T> {
    const startedAt = performance.now();
    const fields = {
      action,
      step,
      sagaId: context.sagaId,
      orderId: context.orderId,
      attempt: context.attempt,
    };
    try {
      const result = await run();
      this.logger.log('Saga step completed', {
        ...fields,
        outcome: 'success',
        durationMs: performance.now() - startedAt,
        ...(context.ledgerEntryId && { ledgerEntryId: context.ledgerEntryId }),
      });
      return result;
    } catch (error) {
      this.logger.warn('Saga step failed', {
        ...fields,
        outcome: 'failed',
        durationMs: performance.now() - startedAt,
        errorType: errorType(error),
      });
      throw error;
    }
  }
}
