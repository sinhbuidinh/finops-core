import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { createClient } from 'redis';

const MARK_EXHAUSTED = `
  local time = redis.call('TIME')
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
  if tonumber(ARGV[1]) > now then
    redis.call('SET', KEYS[1], '1', 'PXAT', ARGV[1])
  end
  return 1
`;

@Injectable()
export class RedisQuotaCache implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisQuotaCache.name);
  private client?: ReturnType<typeof createClient>;

  onModuleInit(): void {
    const url =
      process.env.REDIS_URL ??
      (process.env.REDIS_HOST
        ? `redis://${process.env.REDIS_HOST}:${process.env.REDIS_PORT ?? '6379'}`
        : undefined);
    if (url)
      void this.connect(url).catch(() =>
        this.logger.warn('Redis quota cache unavailable'),
      );
  }

  async connect(url: string): Promise<void> {
    const client = createClient({
      url,
      disableOfflineQueue: true,
      socket: { connectTimeout: 500 },
    });
    client.on('error', () => undefined);
    this.client = client;
    await client.connect();
  }

  onModuleDestroy(): void {
    if (this.client?.isOpen) this.client.destroy();
  }

  async isExhausted(key: string): Promise<boolean> {
    const client = this.client;
    if (!client?.isReady) return false;
    try {
      return (
        (await client
          .withCommandOptions({ abortSignal: AbortSignal.timeout(150) })
          .exists(key)) === 1
      );
    } catch {
      return false;
    }
  }

  async markExhausted(key: string, expiresAt: number): Promise<void> {
    const client = this.client;
    if (!client?.isReady) return;
    try {
      await client
        .withCommandOptions({ abortSignal: AbortSignal.timeout(150) })
        .eval(MARK_EXHAUSTED, {
          keys: [key],
          arguments: [String(expiresAt)],
        });
    } catch {
      // PostgreSQL remains authoritative when Redis is unavailable.
    }
  }
}
