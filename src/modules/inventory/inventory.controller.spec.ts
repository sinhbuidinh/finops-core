import { InventoryController } from './inventory.controller.js';
import { InventoryItem } from './domain/inventory-item.js';

describe('InventoryController', () => {
  const inventory = {
    createItem: vi.fn(), getItem: vi.fn(), reserve: vi.fn(), release: vi.fn(),
  };
  const controller = new InventoryController(inventory as never);

  beforeEach(() => vi.clearAllMocks());

  it('forwards each route operation to the service', async () => {
    inventory.getItem.mockResolvedValueOnce(InventoryItem.create({ tenantId: 'tenant-1', id: 'sku', totalQty: 2, reservedQty: 1 }));
    await controller.createItem('tenant-1', { id: 'sku', totalQty: 2 });
    await expect(controller.getItem('tenant-1', 'sku')).resolves.toMatchObject({ totalQty: 2, reservedQty: 1, availableQty: 1 });
    await controller.reserve('tenant-1', 'sku', 1);
    await controller.release('tenant-1', 'r1');
    expect(inventory.createItem).toHaveBeenCalledWith({ tenantId: 'tenant-1', id: 'sku', totalQty: 2 });
    expect(inventory.getItem).toHaveBeenCalledWith('tenant-1', 'sku');
    expect(inventory.reserve).toHaveBeenCalledWith('tenant-1', 'sku', 1);
    expect(inventory.release).toHaveBeenCalledWith('tenant-1', 'r1');
  });
});
