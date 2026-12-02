import { HttpStatus, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TenantMissing } from '../application/quota.ports.js';
import { QuotaGuard, RequireQuota } from './quota.guard.js';

@RequireQuota()
class TenantRoute {}

@RequireQuota('platform')
class PlatformRoute {}

class UnmeteredRoute {}

function setup(
  route: typeof TenantRoute,
  request: { user?: object; tenantId?: string } = {},
) {
  const admitRequest = vi
    .fn()
    .mockResolvedValue({ allowed: true, retryAfter: 0 });
  const setHeader = vi.fn();
  const context = {
    getClass: () => route,
    getHandler: () => () => undefined,
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({ setHeader }),
    }),
  } as unknown as ExecutionContext;
  return {
    guard: new QuotaGuard(new Reflector(), { admitRequest }),
    context,
    admitRequest,
    setHeader,
  };
}

describe('QuotaGuard', () => {
  it('allows unmetered routes without consulting the limiter', async () => {
    const { guard, context, admitRequest } = setup(UnmeteredRoute);
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(admitRequest).not.toHaveBeenCalled();
  });

  it.each([{}, { user: {} }])(
    'requires both a user and tenant for tenant quotas',
    async (request) => {
      const { guard, context, admitRequest } = setup(TenantRoute, request);
      await expect(guard.canActivate(context)).rejects.toMatchObject({
        status: HttpStatus.UNAUTHORIZED,
      });
      expect(admitRequest).not.toHaveBeenCalled();
    },
  );

  it('admits platform requests without charging a tenant', async () => {
    const { guard, context, admitRequest } = setup(PlatformRoute, {
      user: {},
      tenantId: 'tenant-1',
    });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(admitRequest).toHaveBeenCalledWith(undefined);
  });

  it('returns a retry delay when the tenant rate limit is exceeded', async () => {
    const { guard, context, admitRequest, setHeader } = setup(TenantRoute, {
      user: {},
      tenantId: 'tenant-1',
    });
    admitRequest.mockResolvedValue({ allowed: false, retryAfter: 7 });
    await expect(guard.canActivate(context)).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
      response: { code: 'RATE_LIMIT_EXCEEDED' },
    });
    expect(admitRequest).toHaveBeenCalledWith('tenant-1');
    expect(setHeader).toHaveBeenCalledWith('Retry-After', 7);
  });

  it('maps a missing tenant to 404 and propagates other limiter failures', async () => {
    const { guard, context, admitRequest } = setup(TenantRoute, {
      user: {},
      tenantId: 'tenant-1',
    });
    admitRequest.mockRejectedValueOnce(new TenantMissing());
    await expect(guard.canActivate(context)).rejects.toMatchObject({
      status: HttpStatus.NOT_FOUND,
    });
    const unavailable = new Error('limiter unavailable');
    admitRequest.mockRejectedValueOnce(unavailable);
    await expect(guard.canActivate(context)).rejects.toBe(unavailable);
  });
});
