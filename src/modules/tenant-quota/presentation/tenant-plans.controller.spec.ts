import { TenantPlansController } from './tenant-plans.controller.js';

describe('TenantPlansController', () => {
  const createTenant = vi.fn();
  const switchPlan = vi.fn();
  const controller = new TenantPlansController({ createTenant, switchPlan });

  beforeEach(() => vi.resetAllMocks());

  it('defaults new tenants to STARTER and returns the created tenant', async () => {
    const tenant = { id: 'tenant-1', plan: 'STARTER' };
    createTenant.mockResolvedValue(tenant);
    await expect(controller.create({ id: tenant.id })).resolves.toEqual(tenant);
    expect(createTenant).toHaveBeenCalledWith(tenant.id, 'STARTER');
  });

  it('rejects invalid tenant IDs and plans before writing', async () => {
    await expect(controller.create({ id: 'invalid tenant' })).rejects.toThrow(
      'valid tenant ID',
    );
    await expect(
      controller.create({ id: 'tenant-1', plan: 'UNKNOWN' }),
    ).rejects.toThrow('Plan must be one of');
    await expect(controller.switchPlan('tenant-1', {})).rejects.toThrow(
      'Plan must be one of',
    );
    expect(createTenant).not.toHaveBeenCalled();
    expect(switchPlan).not.toHaveBeenCalled();
  });

  it('reports duplicate tenants and missing tenants', async () => {
    createTenant.mockResolvedValue(null);
    switchPlan.mockResolvedValue(null);
    await expect(controller.create({ id: 'tenant-1' })).rejects.toThrow(
      'Tenant already exists',
    );
    await expect(
      controller.switchPlan('tenant-2', { plan: 'STARTER' }),
    ).rejects.toThrow('Tenant not found');
  });

  it('returns the updated tenant after a plan switch', async () => {
    const tenant = { id: 'tenant-1', plan: 'STARTER' };
    switchPlan.mockResolvedValue(tenant);
    await expect(
      controller.switchPlan(tenant.id, { plan: tenant.plan }),
    ).resolves.toEqual(tenant);
    expect(switchPlan).toHaveBeenCalledWith(tenant.id, tenant.plan);
  });
});
