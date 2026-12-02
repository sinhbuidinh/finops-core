import { HttpStatus } from '@nestjs/common';
import type { Pool } from 'pg';
import { HealthController } from './health.controller.js';

describe('HealthController', () => {
  it('reports liveness independently and checks PostgreSQL for readiness', async () => {
    const query = vi.fn();
    const controller = new HealthController({ query } as unknown as Pool);

    expect(controller.live()).toEqual({ status: 'ok' });
    expect(query).not.toHaveBeenCalled();
    await expect(controller.ready()).resolves.toEqual({ status: 'ok' });
    expect(query).toHaveBeenCalledWith('SELECT 1');

    query.mockRejectedValueOnce(new Error('database unavailable'));
    await expect(controller.ready()).rejects.toMatchObject({
      status: HttpStatus.SERVICE_UNAVAILABLE,
    });
  });
});
