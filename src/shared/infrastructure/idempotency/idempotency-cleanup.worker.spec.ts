import { IdempotencyCleanupWorker } from './idempotency-cleanup.worker.js';
import type { IdempotencyStore } from './idempotency-store.js';

it('continues purging after a failed run and stops when destroyed', async () => {
  vi.useFakeTimers();
  const purgeExpired = vi
    .fn()
    .mockResolvedValue(0)
    .mockRejectedValueOnce(new Error('database unavailable'));
  const worker = new IdempotencyCleanupWorker({
    purgeExpired,
  } as unknown as IdempotencyStore);
  try {
    worker.onModuleInit();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(purgeExpired).toHaveBeenCalledTimes(2);

    worker.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(purgeExpired).toHaveBeenCalledTimes(2);
  } finally {
    worker.onModuleDestroy();
    vi.useRealTimers();
  }
});
