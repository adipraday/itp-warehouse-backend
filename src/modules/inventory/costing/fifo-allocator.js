import { ConflictError } from '../../../shared/errors/app-error.js';
import * as costLayersRepository from './cost-layers.repository.js';
import { roundQty, subQty } from '../../../shared/quantity.js';

// Locks available FIFO layers oldest-first and allocates quantityNeeded across
// as many as required. Shared by every stock-out path (outbound, transfer,
// opname shortage) since the consumption algorithm itself never varies.
export async function allocateFifo(connection, { warehouseId, itemId, quantityNeeded }) {
  const layers = await costLayersRepository.lockAvailableLayers(connection, warehouseId, itemId);

  let remaining = roundQty(quantityNeeded);
  const allocations = [];
  for (const layer of layers) {
    if (remaining <= 0) break;
    const take = roundQty(Math.min(Number(layer.quantity_remaining), remaining));
    if (take <= 0) continue;
    allocations.push({ costLayerId: layer.id, quantity: take, unitCost: layer.unit_cost });
    remaining = subQty(remaining, take);
  }

  if (remaining > 0) {
    throw new ConflictError('INSUFFICIENT_STOCK', `Insufficient FIFO cost layer quantity for item ${itemId}`);
  }

  return allocations;
}
