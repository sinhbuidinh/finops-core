import { Logger } from '@nestjs/common';
import { createClient } from 'redis';
import { RedisQuotaCache } from './redis-quota-cache.js';

vi.mock('redis', () => ({ createClient: vi.fn() }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('logs a connection failure and leaves quota checks available', async () => {
  vi.stubEnv('REDIS_URL', 'redis://cache.invalid');
  const warning = vi
    .spyOn(Logger.prototype, 'warn')
    .mockImplementation(() => undefined);
  const cache = new RedisQuotaCache();
  const connect = vi
    .spyOn(cache, 'connect')
    .mockRejectedValue(new Error('offline'));

  cache.onModuleInit();
  await vi.waitFor(() =>
    expect(warning).toHaveBeenCalledWith('Redis quota cache unavailable'),
  );
  expect(connect).toHaveBeenCalledWith('redis://cache.invalid');
  await expect(cache.isExhausted('quota')).resolves.toBe(false);
});

it('falls back when a connected Redis client fails to read or write', async () => {
  const failure = new Error('command failed');
  const exists = vi.fn().mockRejectedValue(failure);
  const evaluate = vi.fn().mockRejectedValue(failure);
  vi.mocked(createClient).mockReturnValue({
    isReady: true,
    connect: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    withCommandOptions: vi.fn().mockReturnValue({ exists, eval: evaluate }),
  } as unknown as ReturnType<typeof createClient>);
  const cache = new RedisQuotaCache();
  await cache.connect('redis://cache.invalid');

  await expect(cache.isExhausted('quota')).resolves.toBe(false);
  await expect(cache.markExhausted('quota', 123)).resolves.toBeUndefined();
  expect(exists).toHaveBeenCalledWith('quota');
  expect(evaluate).toHaveBeenCalledWith(expect.any(String), {
    keys: ['quota'],
    arguments: ['123'],
  });
});
