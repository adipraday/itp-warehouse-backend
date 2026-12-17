import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as repository from '../../src/modules/stock-transfers/stock-transfers.repository.js';
import * as stocksRepository from '../../src/modules/inventory/stocks/stocks.repository.js';
import * as stockMutationsRepository from '../../src/modules/inventory/stock-mutations/stock-mutations.repository.js';
import * as costLayersRepository from '../../src/modules/inventory/costing/cost-layers.repository.js';
import * as costAllocationsRepository from '../../src/modules/inventory/costing/cost-allocations.repository.js';
import * as idempotencyRepository from '../../src/shared/idempotency/idempotency.repository.js';
import * as push from '../../src/shared/notifications/push.js';
import * as unitsRepository from '../../src/modules/items/item-units.repository.js';
import * as service from '../../src/modules/stock-transfers/stock-transfers.service.js';

vi.mock('../../src/modules/stock-transfers/stock-transfers.repository.js');
vi.mock('../../src/shared/notifications/push.js');
vi.mock('../../src/modules/inventory/stocks/stocks.repository.js');
vi.mock('../../src/modules/inventory/stock-mutations/stock-mutations.repository.js');
vi.mock('../../src/modules/inventory/costing/cost-layers.repository.js');
vi.mock('../../src/modules/inventory/costing/cost-allocations.repository.js');
vi.mock('../../src/shared/idempotency/idempotency.repository.js');
vi.mock('../../src/modules/items/item-units.repository.js');
vi.mock('../../src/shared/database/transaction.js', () => ({
  withTransaction: vi.fn((pool, work) => work({}))
}));

const fakePool = { execute: async () => [[]] }; // assertItemsInScope now always reads items (deleted-item check)

function freshIdempotencyRecord() {
  idempotencyRepository.getOrCreate.mockImplementation(async (connection, { key, endpoint, requestHash }) => ({
    id: 1,
    idempotency_key: key,
    endpoint,
    request_hash: requestHash,
    status: 'PROCESSING',
    response_code: null,
    response_body: null
  }));
  idempotencyRepository.markCompleted.mockResolvedValue();
}

const idempotencyOptions = { idempotencyKey: 'key-1', endpoint: 'POST /api/stock-transfers/1/complete', body: {}, ttlHours: 24 };

describe('stock-transfers.service', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('createStockTransfer rejects when source and destination warehouses are the same', async () => {
    const payload = {
      source_warehouse_id: 1,
      destination_warehouse_id: 1,
      transfer_date: '2026-08-25',
      details: [{ item_id: 1, quantity: 5 }]
    };

    await expect(service.createStockTransfer(fakePool, payload)).rejects.toMatchObject({
      statusCode: 400,
      code: 'SAME_WAREHOUSE'
    });
    expect(repository.insertHeader).not.toHaveBeenCalled();
  });

  it('createStockTransfer inserts the header and its details', async () => {
    stocksRepository.getQuantity.mockResolvedValue(10);
    repository.insertHeader.mockResolvedValue(1);
    repository.insertDetails.mockResolvedValue();
    repository.findByIdWithDetails.mockResolvedValue({ id: 1, transfer_number: 'TRF-000001' });

    const payload = {
      source_warehouse_id: 1,
      destination_warehouse_id: 2,
      transfer_date: '2026-08-25',
      details: [{ item_id: 1, quantity: 5 }]
    };
    const result = await service.createStockTransfer(fakePool, payload);

    expect(repository.insertHeader).toHaveBeenCalledWith(expect.anything(), payload, null);
    expect(result).toEqual({ data: { id: 1, transfer_number: 'TRF-000001' } });
  });

  describe('approve by admin-warehouse on the receiving side (2026-10-07)', () => {
    const incoming = { id: 7, status: 'DRAFT', source_warehouse_id: 22, destination_warehouse_id: 24, created_by: 5 };
    const receiver = { userId: 9, role: 'admin-warehouse', assignedWarehouseIds: [24] };

    it('approves an incoming DRAFT transfer for the admin of the destination warehouse', async () => {
      repository.findById.mockResolvedValue(incoming);
      repository.markApproved.mockResolvedValue();
      repository.findByIdWithDetails.mockResolvedValue({ ...incoming, status: 'APPROVED' });

      const result = await service.approveStockTransfer(fakePool, 7, 9, receiver);

      expect(repository.markApproved).toHaveBeenCalledWith(fakePool, 7, 9);
      expect(result.data.status).toBe('APPROVED');
    });

    it('rejects an admin-warehouse who is not assigned to the destination', async () => {
      repository.findById.mockResolvedValue(incoming);

      await expect(
        service.approveStockTransfer(fakePool, 7, 9, { ...receiver, assignedWarehouseIds: [30] })
      ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
      expect(repository.markApproved).not.toHaveBeenCalled();
    });

    it('rejects the SENDING side approving its own outgoing transfer', async () => {
      repository.findById.mockResolvedValue(incoming);

      await expect(
        service.approveStockTransfer(fakePool, 7, 9, { ...receiver, assignedWarehouseIds: [22] })
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('rejects when the admin is assigned to BOTH warehouses (admin-bu approves those)', async () => {
      repository.findById.mockResolvedValue(incoming);

      await expect(
        service.approveStockTransfer(fakePool, 7, 9, { ...receiver, assignedWarehouseIds: [22, 24] })
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('rejects approving a transfer they created themselves', async () => {
      repository.findById.mockResolvedValue({ ...incoming, created_by: 9 });

      await expect(service.approveStockTransfer(fakePool, 7, 9, receiver)).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('created yourself')
      });
    });

    describe('approval notification to the sending side', () => {
      const approvedRow = { ...incoming, status: 'APPROVED', transfer_number: 'TRF-000007' };

      it('tells the source warehouse admin-warehouse + staff-gudang it is ready to complete (deep-links to the transfer)', async () => {
        repository.findById.mockResolvedValue(incoming);
        repository.markApproved.mockResolvedValue();
        repository.findByIdWithDetails.mockResolvedValue(approvedRow);

        await service.approveStockTransfer(fakePool, 7, 9, receiver);

        expect(push.notifyWarehouseRoles).toHaveBeenCalledTimes(1);
        expect(push.notifyWarehouseRoles).toHaveBeenCalledWith(fakePool, {
          warehouseId: 22,
          roles: ['admin-warehouse', 'staff-gudang'],
          title: 'Transfer Stok Disetujui',
          body: 'TRF-000007 sudah disetujui dan siap diselesaikan.',
          data: { type: 'stock_transfer', id: 7 }
        });
      });

      it('notifies the same way when an admin-bu approves', async () => {
        repository.findById.mockResolvedValue(incoming);
        repository.markApproved.mockResolvedValue();
        repository.findByIdWithDetails.mockResolvedValue(approvedRow);

        await service.approveStockTransfer(fakePool, 7, 3, { userId: 3, role: 'admin-bu', buIds: [11] });

        expect(push.notifyWarehouseRoles).toHaveBeenCalledWith(
          fakePool,
          expect.objectContaining({ warehouseId: 22, data: { type: 'stock_transfer', id: 7 } })
        );
      });

      it('never fails the approval if the notification throws', async () => {
        repository.findById.mockResolvedValue(incoming);
        repository.markApproved.mockResolvedValue();
        repository.findByIdWithDetails.mockResolvedValue(approvedRow);
        push.notifyWarehouseRoles.mockRejectedValue(new Error('fcm down'));
        vi.spyOn(console, 'warn').mockImplementation(() => {});

        const result = await service.approveStockTransfer(fakePool, 7, 9, receiver);

        expect(result.data.status).toBe('APPROVED');
      });

      it('sends nothing when the approval is refused or the transfer is not a DRAFT', async () => {
        repository.findById.mockResolvedValue(incoming);
        await expect(
          service.approveStockTransfer(fakePool, 7, 9, { ...receiver, assignedWarehouseIds: [30] })
        ).rejects.toMatchObject({ statusCode: 403 });

        repository.findById.mockResolvedValue({ ...incoming, status: 'APPROVED' });
        await expect(service.approveStockTransfer(fakePool, 7, 9, receiver)).rejects.toMatchObject({ statusCode: 409 });

        expect(push.notifyWarehouseRoles).not.toHaveBeenCalled();
      });
    });

    it('does not restrict admin-bu / super-admin (no assignment context)', async () => {
      repository.findById.mockResolvedValue(incoming);
      repository.markApproved.mockResolvedValue();
      repository.findByIdWithDetails.mockResolvedValue({ ...incoming, status: 'APPROVED' });

      await expect(
        service.approveStockTransfer(fakePool, 7, 3, { userId: 3, role: 'admin-bu', buIds: [11] })
      ).resolves.toBeDefined();
      await expect(service.approveStockTransfer(fakePool, 7, 3)).resolves.toBeDefined();
    });
  });

  it('approveStockTransfer rejects when the transfer is not DRAFT', async () => {
    repository.findById.mockResolvedValue({ id: 1, status: 'APPROVED' });

    await expect(service.approveStockTransfer(fakePool, 1)).rejects.toMatchObject({
      statusCode: 409,
      code: 'INVALID_STATUS'
    });
  });

  it('cancelStockTransfer allows cancellation from APPROVED', async () => {
    repository.findById.mockResolvedValue({ id: 1, status: 'APPROVED' });
    repository.markCancelled.mockResolvedValue();
    repository.findByIdWithDetails.mockResolvedValue({ id: 1, status: 'CANCELLED' });

    const result = await service.cancelStockTransfer(fakePool, 1);

    expect(result).toEqual({ data: { id: 1, status: 'CANCELLED' } });
  });

  it('cancelStockTransfer rejects cancellation from COMPLETED', async () => {
    repository.findById.mockResolvedValue({ id: 1, status: 'COMPLETED' });

    await expect(service.cancelStockTransfer(fakePool, 1)).rejects.toMatchObject({
      statusCode: 409,
      code: 'INVALID_STATUS'
    });
  });

  it('completeStockTransfer moves FIFO value from the source to the destination warehouse without revenue/COGS', async () => {
    freshIdempotencyRecord();
    repository.findByIdForUpdate.mockResolvedValue({ id: 1, source_warehouse_id: 1, destination_warehouse_id: 2, status: 'APPROVED' });
    repository.findDetails.mockResolvedValue([{ item_id: 1, quantity: 4 }]);
    stocksRepository.ensureRow.mockResolvedValue();
    stocksRepository.lockRow.mockResolvedValue({ id: 1, quantity: 10 });
    costLayersRepository.lockAvailableLayers.mockResolvedValue([{ id: 7, quantity_remaining: 10, unit_cost: '50000.00' }]);
    stockMutationsRepository.create.mockResolvedValueOnce(101).mockResolvedValueOnce(102);
    costLayersRepository.consume.mockResolvedValue();
    costAllocationsRepository.create.mockResolvedValue();
    costLayersRepository.create.mockResolvedValue(201);
    stocksRepository.decrement.mockResolvedValue();
    stocksRepository.increment.mockResolvedValue();
    repository.markCompleted.mockResolvedValue();
    repository.findByIdWithDetails.mockResolvedValue({ id: 1, status: 'COMPLETED' });

    const result = await service.completeStockTransfer(fakePool, 1, idempotencyOptions);

    expect(stockMutationsRepository.create).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({ warehouse_id: 1, type: 'OUT', direction: 'OUT', quantity: 4, total_cost: '200000.00' })
    );
    expect(stockMutationsRepository.create).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({ warehouse_id: 2, type: 'IN', direction: 'IN', quantity: 4, total_cost: '200000.00' })
    );
    expect(costLayersRepository.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        warehouse_id: 2,
        item_id: 1,
        origin_cost_layer_id: 7,
        quantity_received: 4,
        quantity_remaining: 4,
        unit_cost: '50000.00'
      })
    );
    expect(stocksRepository.decrement).toHaveBeenCalledWith(expect.anything(), 1, 1, 4);
    expect(stocksRepository.increment).toHaveBeenCalledWith(expect.anything(), 2, 1, 4);
    expect(result.statusCode).toBe(200);
  });

  it('completeStockTransfer rejects when the source warehouse lacks enough stock', async () => {
    freshIdempotencyRecord();
    repository.findByIdForUpdate.mockResolvedValue({ id: 1, source_warehouse_id: 1, destination_warehouse_id: 2, status: 'APPROVED' });
    repository.findDetails.mockResolvedValue([{ item_id: 1, quantity: 100 }]);
    stocksRepository.ensureRow.mockResolvedValue();
    stocksRepository.lockRow.mockResolvedValue({ id: 1, quantity: 3 });

    await expect(service.completeStockTransfer(fakePool, 1, idempotencyOptions)).rejects.toMatchObject({
      statusCode: 409,
      code: 'INSUFFICIENT_STOCK'
    });
    expect(stockMutationsRepository.create).not.toHaveBeenCalled();
  });

  it('completeStockTransfer rejects when the transfer is not APPROVED', async () => {
    freshIdempotencyRecord();
    repository.findByIdForUpdate.mockResolvedValue({ id: 1, source_warehouse_id: 1, destination_warehouse_id: 2, status: 'DRAFT' });

    await expect(service.completeStockTransfer(fakePool, 1, idempotencyOptions)).rejects.toMatchObject({
      statusCode: 409,
      code: 'INVALID_STATUS'
    });
  });
});

// Regression coverage for the 2026-09-08 cross-tenant leak.
describe('stock-transfers.service — source warehouse must hold the stock (2026-11-21)', () => {
  const transfer = (details) => ({
    source_warehouse_id: 1,
    destination_warehouse_id: 2,
    transfer_date: '2026-11-21',
    details
  });

  beforeEach(() => {
    vi.resetAllMocks();
    repository.insertHeader.mockResolvedValue(1);
    repository.insertDetails.mockResolvedValue();
    repository.findByIdWithDetails.mockResolvedValue({ id: 1, source_warehouse_id: 1, destination_warehouse_id: 2 });
  });

  it('rejects when the source warehouse has no stock of the item at all', async () => {
    stocksRepository.getQuantity.mockResolvedValue(0);

    await expect(service.createStockTransfer(fakePool, transfer([{ item_id: 7, quantity: 5 }]))).rejects.toMatchObject({
      statusCode: 409,
      code: 'INSUFFICIENT_STOCK',
      details: [{ item_id: 7, requested: 5, available: 0 }]
    });
    expect(repository.insertHeader).not.toHaveBeenCalled();
    expect(repository.insertDetails).not.toHaveBeenCalled();
  });

  it('rejects when the quantity is more than the source warehouse holds', async () => {
    stocksRepository.getQuantity.mockResolvedValue(3);

    await expect(service.createStockTransfer(fakePool, transfer([{ item_id: 7, quantity: 4 }]))).rejects.toMatchObject({
      code: 'INSUFFICIENT_STOCK',
      details: [{ item_id: 7, requested: 4, available: 3 }]
    });
    expect(repository.insertHeader).not.toHaveBeenCalled();
  });

  it('allows a quantity exactly equal to the stock on hand', async () => {
    stocksRepository.getQuantity.mockResolvedValue(5);

    await expect(service.createStockTransfer(fakePool, transfer([{ item_id: 7, quantity: 5 }]))).resolves.toMatchObject({
      data: { id: 1 }
    });
    expect(repository.insertHeader).toHaveBeenCalled();
  });

  it('reads the stock of the SOURCE warehouse, not the destination', async () => {
    stocksRepository.getQuantity.mockResolvedValue(5);

    await service.createStockTransfer(fakePool, transfer([{ item_id: 7, quantity: 5 }]));

    expect(stocksRepository.getQuantity).toHaveBeenCalledWith(fakePool, 1, 7);
    expect(stocksRepository.getQuantity).not.toHaveBeenCalledWith(expect.anything(), 2, expect.anything());
  });

  it('adds up the same item on several lines (in different units) before comparing', async () => {
    stocksRepository.getQuantity.mockResolvedValue(5);
    unitsRepository.findItemUnitInfo.mockResolvedValue([{ id: 7, unit: 'PCS', allow_decimal: 0 }]);
    unitsRepository.findByIds.mockResolvedValue([{ id: 9, item_id: 7, name: 'PAK', conversion_factor: '3.0000', deleted_at: null }]);

    // 3 PCS + 1 PAK of 3 = 6 PCS, more than the 5 on hand.
    await expect(
      service.createStockTransfer(
        fakePool,
        transfer([
          { item_id: 7, quantity: 3 },
          { item_id: 7, unit_id: 9, quantity: 1 }
        ])
      )
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK', details: [{ item_id: 7, requested: 6, available: 5 }] });
  });

  it('rejects the same item twice in the same unit', async () => {
    stocksRepository.getQuantity.mockResolvedValue(50);

    await expect(
      service.createStockTransfer(
        fakePool,
        transfer([
          { item_id: 7, quantity: 3 },
          { item_id: 7, quantity: 3 }
        ])
      )
    ).rejects.toMatchObject({ statusCode: 400, code: 'DUPLICATE_LINE' });
  });

  it('reports every short item, not just the first, and still lets the well-stocked ones pass', async () => {
    stocksRepository.getQuantity.mockImplementation(async (db, warehouseId, itemId) => ({ 7: 0, 8: 10, 9: 1 })[itemId]);

    await expect(
      service.createStockTransfer(
        fakePool,
        transfer([
          { item_id: 7, quantity: 2 },
          { item_id: 8, quantity: 4 },
          { item_id: 9, quantity: 2 }
        ])
      )
    ).rejects.toMatchObject({
      details: [
        { item_id: 7, requested: 2, available: 0 },
        { item_id: 9, requested: 2, available: 1 }
      ]
    });
  });

  it('treats an unreadable stock value as insufficient rather than letting it through', async () => {
    stocksRepository.getQuantity.mockResolvedValue(undefined);

    await expect(service.createStockTransfer(fakePool, transfer([{ item_id: 7, quantity: 1 }]))).rejects.toMatchObject({
      code: 'INSUFFICIENT_STOCK'
    });
  });

  describe('updating a DRAFT', () => {
    beforeEach(() => {
      repository.findById.mockResolvedValue({ id: 1, status: 'DRAFT' });
      repository.updateHeader.mockResolvedValue();
      repository.replaceDetails.mockResolvedValue();
    });

    it('rejects raising the quantity above the stock on hand', async () => {
      stocksRepository.getQuantity.mockResolvedValue(2);

      await expect(service.updateStockTransfer(fakePool, 1, transfer([{ item_id: 7, quantity: 9 }]))).rejects.toMatchObject({
        statusCode: 409,
        code: 'INSUFFICIENT_STOCK'
      });
      expect(repository.updateHeader).not.toHaveBeenCalled();
      expect(repository.replaceDetails).not.toHaveBeenCalled();
    });

    it('rejects switching to a source warehouse that does not hold the item', async () => {
      stocksRepository.getQuantity.mockImplementation(async (db, warehouseId) => (warehouseId === 1 ? 10 : 0));

      await expect(
        service.updateStockTransfer(fakePool, 1, { ...transfer([{ item_id: 7, quantity: 5 }]), source_warehouse_id: 3 })
      ).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });
    });

    it('accepts an update that fits the stock', async () => {
      stocksRepository.getQuantity.mockResolvedValue(10);
      repository.findByIdWithDetails.mockResolvedValue({ id: 1 });

      await expect(service.updateStockTransfer(fakePool, 1, transfer([{ item_id: 7, quantity: 10 }]))).resolves.toMatchObject({
        data: { id: 1 }
      });
      expect(repository.replaceDetails).toHaveBeenCalled();
    });
  });
});

describe('stock-transfers.service — item bu_id scoping', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('rejects a detail line whose item is outside the caller\'s business units', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([[{ id: 1, bu_id: 99 }]]) };
    const payload = {
      source_warehouse_id: 1,
      destination_warehouse_id: 2,
      transfer_date: '2026-08-25',
      details: [{ item_id: 1, quantity: 5 }]
    };

    await expect(service.createStockTransfer(pool, payload, null, [11])).rejects.toMatchObject({
      statusCode: 403,
      code: 'FORBIDDEN'
    });
    expect(repository.insertHeader).not.toHaveBeenCalled();
    expect(stocksRepository.getQuantity).not.toHaveBeenCalled();
  });

  it('passes when the referenced item is in scope', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([[{ id: 1, bu_id: 11 }]]) };
    stocksRepository.getQuantity.mockResolvedValue(10);
    repository.insertHeader.mockResolvedValue(1);
    repository.insertDetails.mockResolvedValue();
    repository.findByIdWithDetails.mockResolvedValue({ id: 1 });
    const payload = {
      source_warehouse_id: 1,
      destination_warehouse_id: 2,
      transfer_date: '2026-08-25',
      details: [{ item_id: 1, quantity: 5 }]
    };

    await expect(service.createStockTransfer(pool, payload, null, [11])).resolves.toMatchObject({ data: { id: 1 } });
  });
});
