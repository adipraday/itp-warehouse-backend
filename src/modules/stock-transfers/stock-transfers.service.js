import { NotFoundError, ConflictError, BadRequestError } from '../../shared/errors/app-error.js';
import { addQty, qtyEquals } from '../../shared/quantity.js';
import { parsePagination } from '../../shared/utils/pagination.js';
import { withTransaction } from '../../shared/database/transaction.js';
import { withIdempotency } from '../../shared/idempotency/idempotency.guard.js';
import { allocateFifo } from '../inventory/costing/fifo-allocator.js';
import * as repository from './stock-transfers.repository.js';
import * as stocksRepository from '../inventory/stocks/stocks.repository.js';
import * as stockMutationsRepository from '../inventory/stock-mutations/stock-mutations.repository.js';
import * as costLayersRepository from '../inventory/costing/cost-layers.repository.js';
import * as costAllocationsRepository from '../inventory/costing/cost-allocations.repository.js';
import { assertItemsInScope } from '../../shared/auth/master-data-scope.js';
import * as warehousesRepository from '../warehouses/warehouses.repository.js';
import { notifyStakeholders, notifyWarehouseRoles } from '../../shared/notifications/push.js';
import { checkLowStock } from '../../shared/notifications/stock-alerts.js';

function assertDifferentWarehouses(payload) {
  if (payload.source_warehouse_id === payload.destination_warehouse_id) {
    throw new BadRequestError('SAME_WAREHOUSE', 'source_warehouse_id and destination_warehouse_id must differ');
  }
}

// A transfer may only ask for stock the source warehouse actually holds (2026-11-21): the item must
// have stock there and the quantity may not exceed it. The same item on several lines is summed.
// This is an early, unlocked check so the requester hears about it now rather than when someone
// tries to complete; stock can still change in between, so completeStockTransfer keeps its own
// locked check as the authoritative one.
async function assertSufficientSourceStock(db, sourceWarehouseId, details) {
  const requested = new Map();
  for (const { item_id: itemId, quantity } of details) {
    requested.set(itemId, addQty(requested.get(itemId) ?? 0, quantity));
  }

  const shortages = [];
  for (const [itemId, quantity] of requested) {
    const available = Number(await stocksRepository.getQuantity(db, sourceWarehouseId, itemId));
    if (!(available >= quantity)) shortages.push({ item_id: itemId, requested: quantity, available });
  }

  if (shortages.length > 0) {
    const summary = shortages
      .map((s) => `item ${s.item_id} (available ${s.available}, requested ${s.requested})`)
      .join(', ');
    throw new ConflictError('INSUFFICIENT_STOCK', `Insufficient stock at the source warehouse: ${summary}`, shortages);
  }
}

async function assertReversalTarget(db, reversalOfTransferId, reversalReason) {
  if (!reversalOfTransferId) return;
  if (!reversalReason) {
    throw new BadRequestError('REVERSAL_REASON_REQUIRED', 'reversal_reason is required when reversal_of_transfer_id is set');
  }
  const original = await repository.findById(db, reversalOfTransferId);
  if (!original || original.status !== 'COMPLETED') {
    throw new BadRequestError('INVALID_REVERSAL_TARGET', 'reversal_of_transfer_id must reference a COMPLETED stock transfer');
  }
}

export async function listStockTransfers(db, query, buIds = null, assignedWarehouseIds = null) {
  const { page, per_page, offset } = parsePagination(query);
  const filter = {
    sourceWarehouseId: query.source_warehouse_id ?? null,
    destinationWarehouseId: query.destination_warehouse_id ?? null,
    status: query.status ?? null,
    buIds,
    assignedWarehouseIds
  };
  const [data, total] = await Promise.all([
    repository.findAll(db, { ...filter, limit: per_page, offset }),
    repository.count(db, filter)
  ]);
  return { data, meta: { page, per_page, total } };
}

export async function getStockTransfer(db, id) {
  const transfer = await repository.findByIdWithDetails(db, id);
  if (!transfer) throw new NotFoundError(`Stock transfer ${id} not found`);
  return { data: transfer };
}

export async function createStockTransfer(pool, payload, userId = null, buIds = null) {
  assertDifferentWarehouses(payload);
  await assertReversalTarget(pool, payload.reversal_of_transfer_id, payload.reversal_reason);
  await assertItemsInScope(pool, payload.details.map((d) => d.item_id), buIds);
  await assertSufficientSourceStock(pool, payload.source_warehouse_id, payload.details);

  const id = await withTransaction(pool, async (connection) => {
    const transferId = await repository.insertHeader(connection, payload, userId);
    await repository.insertDetails(connection, transferId, payload.details);
    return transferId;
  });

  const created = await repository.findByIdWithDetails(pool, id);

  // No separate "submit" step for stock-transfers — a DRAFT is already
  // awaiting admin-bu's approval the moment it's created. Two warehouses
  // are involved (source and destination), so their admin-warehouse each
  // get told separately — admin-bu/owner only once. Best-effort: a failure
  // here must never fail the create that already succeeded above.
  try {
    const title = 'Transfer Stok Menunggu Persetujuan';
    const body = `${created.transfer_number} menunggu persetujuan Anda.`;
    const data = { type: 'stock_transfer', id: created.id };

    const sourceWarehouse = await warehousesRepository.findById(pool, created.source_warehouse_id);
    await notifyStakeholders(pool, {
      buId: sourceWarehouse?.bu_id ?? null,
      includeOwner: true,
      warehouseId: created.source_warehouse_id,
      warehouseRoles: ['admin-warehouse'],
      title,
      body,
      data
    });
    await notifyWarehouseRoles(pool, {
      warehouseId: created.destination_warehouse_id,
      roles: ['admin-warehouse'],
      title,
      body,
      data
    });
  } catch (error) {
    console.warn('[push] stock-transfer create notification failed', { id, error: error.message });
  }

  return { data: created };
}

export async function updateStockTransfer(pool, id, payload, buIds = null) {
  const existing = await repository.findById(pool, id);
  if (!existing) throw new NotFoundError(`Stock transfer ${id} not found`);
  if (existing.status !== 'DRAFT') {
    throw new ConflictError('INVALID_STATUS', 'Only a DRAFT stock transfer can be updated');
  }
  assertDifferentWarehouses(payload);
  await assertItemsInScope(pool, payload.details.map((d) => d.item_id), buIds);
  await assertSufficientSourceStock(pool, payload.source_warehouse_id, payload.details);

  await withTransaction(pool, async (connection) => {
    await repository.updateHeader(connection, id, payload);
    await repository.replaceDetails(connection, id, payload.details);
  });

  const updated = await repository.findByIdWithDetails(pool, id);
  return { data: updated };
}

export async function deleteStockTransfer(pool, id) {
  const existing = await repository.findById(pool, id);
  if (!existing) throw new NotFoundError(`Stock transfer ${id} not found`);
  if (existing.status !== 'DRAFT') {
    throw new ConflictError('INVALID_STATUS', 'Only a DRAFT stock transfer can be deleted');
  }

  await repository.remove(pool, id);
  return { data: { id: Number(id) } };
}

function forbidden(message) {
  const error = new Error(message);
  error.statusCode = 403;
  error.code = 'FORBIDDEN';
  return error;
}

// admin-warehouse may approve only a transfer that is INCOMING to a warehouse they are
// assigned to (2026-10-07). Segregation of duty: the receiving side is the independent check, so
//   - the destination must be one of their warehouses,
//   - the source must NOT be (a transfer between two of their own warehouses is not "from
//     another warehouse" — admin-bu approves those), and
//   - they must not be the one who created it.
// Any other role that reaches this point (admin-bu, super-admin) keeps its existing behaviour;
// BU/warehouse scope for them was already enforced by buScope() on the route.
export function assertMayApproveTransfer(transfer, context) {
  if (context?.role !== 'admin-warehouse') return;

  const assigned = (context.assignedWarehouseIds ?? []).map(Number);
  if (!assigned.includes(Number(transfer.destination_warehouse_id))) {
    throw forbidden('You may only approve a transfer sent to a warehouse you are assigned to');
  }
  if (assigned.includes(Number(transfer.source_warehouse_id))) {
    throw forbidden('A transfer between two of your own warehouses must be approved by an admin-bu');
  }
  if (transfer.created_by != null && Number(transfer.created_by) === Number(context.userId)) {
    throw forbidden('You cannot approve a transfer you created yourself');
  }
}

export async function approveStockTransfer(pool, id, userId = null, context = null) {
  const existing = await repository.findById(pool, id);
  if (!existing) throw new NotFoundError(`Stock transfer ${id} not found`);
  assertMayApproveTransfer(existing, context);
  if (existing.status !== 'DRAFT') {
    throw new ConflictError('INVALID_STATUS', 'Only a DRAFT stock transfer can be approved');
  }

  await repository.markApproved(pool, id, userId);
  const approved = await repository.findByIdWithDetails(pool, id);

  // The sending side is who has to act next (complete = the stock actually moves), and whoever
  // approved is usually someone else (admin-bu, or the receiving warehouse's admin) — so tell the
  // source warehouse's staff it is ready (2026-10-07). Best-effort: never fails an approval that
  // already committed.
  try {
    await notifyWarehouseRoles(pool, {
      warehouseId: approved.source_warehouse_id,
      roles: ['admin-warehouse', 'staff-gudang'],
      title: 'Transfer Stok Disetujui',
      body: `${approved.transfer_number} sudah disetujui dan siap diselesaikan.`,
      data: { type: 'stock_transfer', id: approved.id }
    });
  } catch (error) {
    console.warn('[push] stock-transfer approve notification failed', { id, error: error.message });
  }

  return { data: approved };
}

export async function cancelStockTransfer(pool, id) {
  const existing = await repository.findById(pool, id);
  if (!existing) throw new NotFoundError(`Stock transfer ${id} not found`);
  if (existing.status !== 'DRAFT' && existing.status !== 'APPROVED') {
    throw new ConflictError('INVALID_STATUS', 'Only a DRAFT or APPROVED stock transfer can be cancelled');
  }

  await repository.markCancelled(pool, id);
  const cancelled = await repository.findByIdWithDetails(pool, id);
  return { data: cancelled };
}

export async function completeStockTransfer(pool, id, { idempotencyKey, endpoint, body, ttlHours, userId = null }) {
  let affectedPairs = [];
  const result = await withTransaction(pool, (connection) =>
    withIdempotency(connection, { key: idempotencyKey, endpoint, body, ttlHours }, async () => {
      const transfer = await repository.findByIdForUpdate(connection, id);
      if (!transfer) throw new NotFoundError(`Stock transfer ${id} not found`);
      if (transfer.status !== 'APPROVED') {
        throw new ConflictError('INVALID_STATUS', 'Only an APPROVED stock transfer can be completed');
      }

      const details = await repository.findDetails(connection, id);
      // Only the source side can go low/out — the destination only ever
      // gains stock from this operation.
      affectedPairs = details.map((d) => ({ warehouseId: transfer.source_warehouse_id, itemId: d.item_id }));

      for (const detail of details) {
        await stocksRepository.ensureRow(connection, transfer.source_warehouse_id, detail.item_id);
        const sourceStock = await stocksRepository.lockRow(connection, transfer.source_warehouse_id, detail.item_id);

        if (sourceStock.quantity < detail.quantity) {
          throw new ConflictError('INSUFFICIENT_STOCK', `Insufficient stock for item ${detail.item_id} at the source warehouse`);
        }

        const allocations = await allocateFifo(connection, {
          warehouseId: transfer.source_warehouse_id,
          itemId: detail.item_id,
          quantityNeeded: detail.quantity
        });

        const totalCost = allocations
          .reduce((sum, allocation) => sum + allocation.quantity * Number(allocation.unitCost), 0)
          .toFixed(2);

        const outMutationId = await stockMutationsRepository.create(connection, {
          warehouse_id: transfer.source_warehouse_id,
          item_id: detail.item_id,
          type: 'OUT',
          direction: 'OUT',
          quantity: detail.quantity,
          total_cost: totalCost,
          source_type: 'STOCK_TRANSFER',
          source_id: transfer.id,
          stock_transfer_id: transfer.id
        });

        let allocatedTotal = 0;
        for (const allocation of allocations) {
          await costLayersRepository.consume(connection, allocation.costLayerId, allocation.quantity);
          await costAllocationsRepository.create(connection, {
            consumption_mutation_id: outMutationId,
            cost_layer_id: allocation.costLayerId,
            quantity: allocation.quantity,
            unit_cost: allocation.unitCost
          });
          allocatedTotal = addQty(allocatedTotal, allocation.quantity);
        }

        if (!qtyEquals(allocatedTotal, detail.quantity)) {
          throw new ConflictError('FIFO_ALLOCATION_MISMATCH', 'FIFO allocation quantity does not match mutation quantity');
        }

        await stocksRepository.decrement(connection, transfer.source_warehouse_id, detail.item_id, detail.quantity);

        await stocksRepository.ensureRow(connection, transfer.destination_warehouse_id, detail.item_id);
        await stocksRepository.lockRow(connection, transfer.destination_warehouse_id, detail.item_id);

        const inMutationId = await stockMutationsRepository.create(connection, {
          warehouse_id: transfer.destination_warehouse_id,
          item_id: detail.item_id,
          type: 'IN',
          direction: 'IN',
          quantity: detail.quantity,
          total_cost: totalCost,
          source_type: 'STOCK_TRANSFER',
          source_id: transfer.id,
          stock_transfer_id: transfer.id
        });

        for (const allocation of allocations) {
          await costLayersRepository.create(connection, {
            warehouse_id: transfer.destination_warehouse_id,
            item_id: detail.item_id,
            source_stock_mutation_id: inMutationId,
            origin_cost_layer_id: allocation.costLayerId,
            quantity_received: allocation.quantity,
            quantity_remaining: allocation.quantity,
            unit_cost: allocation.unitCost
          });
        }

        await stocksRepository.increment(connection, transfer.destination_warehouse_id, detail.item_id, detail.quantity);
      }

      await repository.markCompleted(connection, id, userId);
      const completed = await repository.findByIdWithDetails(connection, id);

      return { statusCode: 200, body: { data: completed } };
    })
  );

  // Best-effort, after the transaction has committed — never inside it,
  // a push-notification network call must not hold a row lock open.
  if (affectedPairs.length > 0) {
    checkLowStock(pool, affectedPairs).catch(() => {});
  }
  return result;
}
