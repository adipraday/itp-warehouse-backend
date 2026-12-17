import { ConflictError } from '../../shared/errors/app-error.js';
import { addQty, qtyEquals } from '../../shared/quantity.js';
import { allocateFifo } from './costing/fifo-allocator.js';
import * as stocksRepository from './stocks/stocks.repository.js';
import * as stockMutationsRepository from './stock-mutations/stock-mutations.repository.js';
import * as costLayersRepository from './costing/cost-layers.repository.js';
import * as costAllocationsRepository from './costing/cost-allocations.repository.js';

// The two halves every document uses to move stock, shared so each document only decides WHAT moves.
// Both work on ONE item in base units and write exactly one stock_mutations row (it is unique per
// document, warehouse, item and direction): callers with several lines of one item (1 DUS + 3 PCS)
// group them first (groupLinesByItem in items/item-units.resolver.js).
//
// `source` carries the mutation's provenance: { source_type, source_id } plus the matching foreign key
// (inventory_transaction_id, return_id, stock_transfer_id or stock_opname_id).

// Takes `quantity` out of a warehouse via FIFO. Returns the mutation id, the FIFO cost (string, 2 dp)
// and the layer allocations (a transfer re-creates them at the destination).
export async function stockOut(connection, { warehouseId, itemId, quantity, type = 'OUT', source, insufficientMessage = null }) {
  await stocksRepository.ensureRow(connection, warehouseId, itemId);
  const stockRow = await stocksRepository.lockRow(connection, warehouseId, itemId);

  if (stockRow.quantity < quantity) {
    throw new ConflictError('INSUFFICIENT_STOCK', insufficientMessage ?? `Insufficient stock for item ${itemId}`);
  }

  const allocations = await allocateFifo(connection, { warehouseId, itemId, quantityNeeded: quantity });
  const totalCost = allocations
    .reduce((sum, allocation) => sum + allocation.quantity * Number(allocation.unitCost), 0)
    .toFixed(2);

  const mutationId = await stockMutationsRepository.create(connection, {
    warehouse_id: warehouseId,
    item_id: itemId,
    type,
    direction: 'OUT',
    quantity,
    total_cost: totalCost,
    ...source
  });

  let allocatedTotal = 0;
  for (const allocation of allocations) {
    await costLayersRepository.consume(connection, allocation.costLayerId, allocation.quantity);
    await costAllocationsRepository.create(connection, {
      consumption_mutation_id: mutationId,
      cost_layer_id: allocation.costLayerId,
      quantity: allocation.quantity,
      unit_cost: allocation.unitCost
    });
    allocatedTotal = addQty(allocatedTotal, allocation.quantity);
  }

  if (!qtyEquals(allocatedTotal, quantity)) {
    throw new ConflictError('FIFO_ALLOCATION_MISMATCH', 'FIFO allocation quantity does not match mutation quantity');
  }

  await stocksRepository.decrement(connection, warehouseId, itemId, quantity);
  return { mutationId, totalCost, allocations };
}

// Puts stock into a warehouse as one mutation with one FIFO layer per entry of `layers`
// ({ quantity, unitCost, originCostLayerId? }, unitCost per BASE unit). Lines bought at different
// prices (1 DUS at the carton price + 3 PCS at the loose price) keep their own cost this way.
// `totalCost` overrides the computed total (a transfer carries the source's exact FIFO cost).
export async function stockIn(connection, { warehouseId, itemId, layers, type = 'IN', source, totalCost = null }) {
  await stocksRepository.ensureRow(connection, warehouseId, itemId);
  await stocksRepository.lockRow(connection, warehouseId, itemId);

  const quantity = layers.reduce((sum, layer) => addQty(sum, layer.quantity), 0);
  const total =
    totalCost ?? layers.reduce((sum, layer) => sum + Number(layer.quantity) * Number(layer.unitCost), 0).toFixed(2);

  const mutationId = await stockMutationsRepository.create(connection, {
    warehouse_id: warehouseId,
    item_id: itemId,
    type,
    direction: 'IN',
    quantity,
    total_cost: total,
    ...source
  });

  for (const layer of layers) {
    await costLayersRepository.create(connection, {
      warehouse_id: warehouseId,
      item_id: itemId,
      source_stock_mutation_id: mutationId,
      ...(layer.originCostLayerId != null ? { origin_cost_layer_id: layer.originCostLayerId } : {}),
      quantity_received: layer.quantity,
      quantity_remaining: layer.quantity,
      unit_cost: layer.unitCost
    });
  }

  await stocksRepository.increment(connection, warehouseId, itemId, quantity);
  return { mutationId, totalCost: total };
}

// Cost of one base unit of a line priced per its own unit: a DUS of 24 at 96,000 costs 4,000 a PCS.
// A base-unit line keeps its price as-is (no rounding at all).
export function baseUnitCost(unitPrice, conversionFactor) {
  const factor = Number(conversionFactor ?? 1);
  if (factor === 1) return unitPrice;
  return (Number(unitPrice) / factor).toFixed(6);
}
