import { NotFoundError, ConflictError, BadRequestError } from '../../shared/errors/app-error.js';
import { parsePagination } from '../../shared/utils/pagination.js';
import { assertRowInScope } from '../../shared/auth/master-data-scope.js';
import { withTransaction } from '../../shared/database/transaction.js';
import * as repository from './items.repository.js';
import * as stocksRepository from '../inventory/stocks/stocks.repository.js';
import * as unitsRepository from './item-units.repository.js';

// At most this many extra units per item (pcs -> pak -> dus -> bal).
export const MAX_UNITS_PER_ITEM = 3;

// Every item the API returns carries its active extra units (smallest first) and allow_decimal as a
// boolean, so the POS and document forms can offer the unit picker without another round trip.
async function withUnits(db, items) {
  const list = items.filter(Boolean);
  if (list.length === 0) return items;
  const units = (await unitsRepository.findActiveByItemIds(db, list.map((item) => Number(item.id)))) ?? [];
  const byItem = new Map();
  for (const unit of units) {
    const key = Number(unit.item_id);
    if (!byItem.has(key)) byItem.set(key, []);
    byItem.get(key).push(unit);
  }
  for (const item of list) {
    item.allow_decimal = Boolean(Number(item.allow_decimal ?? 0));
    item.units = byItem.get(Number(item.id)) ?? [];
  }
  return items;
}

async function withUnitsOne(db, item) {
  await withUnits(db, [item]);
  return item;
}

export async function listItems(db, query, buIds = null) {
  const { page, per_page, offset } = parsePagination(query);
  const [data, total] = await Promise.all([
    repository.findAll(db, { limit: per_page, offset, buIds }),
    repository.count(db, buIds)
  ]);
  return { data: await withUnits(db, data), meta: { page, per_page, total } };
}

export async function getItem(db, id, buIds = null) {
  const item = await repository.findById(db, id);
  if (!item) throw new NotFoundError(`Item ${id} not found`);
  assertRowInScope(item, buIds, 'item');
  return { data: await withUnitsOne(db, item) };
}

// Scoped per bu_id (2026-09-14 fix — same class of bug as sku, found via a
// real user report: two unrelated shops both legitimately stocking the same
// manufactured product, e.g. the same cigarette pack's EAN, "8994796151294")
// — a barcode identifies the PRODUCT, not who's allowed to sell it, so global
// uniqueness was wrong the same way it was wrong for sku.
//
// Units have barcodes too (a DUS carries a different EAN than one PCS), and a scan must resolve to
// exactly one item+unit, so a barcode is unique across items.barcode AND item_units.barcode within the
// business unit. excludeItemId / excludeUnitId skip the row being edited.
async function assertBarcodeAvailable(db, barcode, buId, { excludeItemId = null, excludeUnitId = null } = {}) {
  if (!barcode) return; // barcode is optional — not every item has one yet
  const duplicate = await repository.findByBarcodeInBu(db, barcode, buId);
  const duplicateUnit = await unitsRepository.findByBarcodeInBu(db, barcode, buId);
  if (
    (duplicate && Number(duplicate.id) !== Number(excludeItemId)) ||
    (duplicateUnit && Number(duplicateUnit.id) !== Number(excludeUnitId))
  ) {
    throw new ConflictError(
      'ITEM_BARCODE_EXISTS',
      `Barcode "${barcode}" is already assigned to another item or unit in this business unit`
    );
  }
}

export async function createItem(db, payload, userId = null) {
  const buId = payload.bu_id ?? null;
  const duplicate = await repository.findBySkuInBu(db, payload.sku, buId);
  if (duplicate) {
    throw new ConflictError('ITEM_SKU_EXISTS', `Item SKU "${payload.sku}" already exists in this business unit`);
  }
  await assertBarcodeAvailable(db, payload.barcode, buId);

  const item = await repository.create(db, payload, userId);
  return { data: await withUnitsOne(db, item) };
}

export async function updateItem(db, id, payload, buIds = null) {
  const existing = await repository.findById(db, id);
  if (!existing || existing.deleted_at) throw new NotFoundError(`Item ${id} not found`);
  assertRowInScope(existing, buIds, 'item');

  const buId = payload.bu_id ?? existing.bu_id;
  if (payload.sku !== existing.sku) {
    const duplicate = await repository.findBySkuInBu(db, payload.sku, buId);
    if (duplicate) {
      throw new ConflictError('ITEM_SKU_EXISTS', `Item SKU "${payload.sku}" already exists in this business unit`);
    }
  }
  if (payload.barcode !== existing.barcode) {
    await assertBarcodeAvailable(db, payload.barcode, buId, { excludeItemId: id });
  }

  const wasDecimal = Boolean(Number(existing.allow_decimal ?? 0));
  const allowDecimal = payload.allow_decimal ?? wasDecimal;
  if (wasDecimal && !allowDecimal && (await repository.hasFractionalStock(db, id))) {
    throw new ConflictError(
      'ITEM_HAS_FRACTIONAL_STOCK',
      `Item "${existing.sku}" still has a fractional quantity in stock; decimals cannot be switched off`
    );
  }

  const item = await repository.update(db, id, { ...payload, allow_decimal: allowDecimal });
  return { data: await withUnitsOne(db, item) };
}

// Deletes (archives) an item. Allowed only when every warehouse holds 0 of it and no unfinished
// document still uses it; the row is kept (stock history, documents and cost layers point at it) but
// disappears from every list, picker and scan, and its SKU/barcode become reusable. The stock check
// runs under a row lock on the item's stock rows, so a concurrent movement can't slip past it.
export async function deleteItem(pool, id, buIds = null, userId = null) {
  const existing = await repository.findById(pool, id);
  if (!existing || existing.deleted_at) throw new NotFoundError(`Item ${id} not found`);
  assertRowInScope(existing, buIds, 'item');

  await withTransaction(pool, async (connection) => {
    const stockRows = await repository.lockStockRows(connection, id);
    const withStock = stockRows.filter((row) => Number(row.quantity) !== 0);
    if (withStock.length > 0) {
      throw new ConflictError(
        'ITEM_HAS_STOCK',
        `Item "${existing.sku}" still has stock; every warehouse must be at 0 before it can be deleted`,
        withStock.map((row) => ({ warehouse_id: Number(row.warehouse_id), quantity: Number(row.quantity) }))
      );
    }

    const openDocuments = await repository.findOpenDocumentsUsingItem(connection, id);
    if (openDocuments.length > 0) {
      throw new ConflictError(
        'ITEM_IN_OPEN_DOCUMENTS',
        `Item "${existing.sku}" is still used by documents that are not finished`,
        openDocuments.map((doc) => ({ type: doc.label, number: doc.number, status: doc.status }))
      );
    }

    await repository.markDeleted(connection, id, userId);
  });

  return { data: { id: Number(id), sku: existing.sku, deleted: true } };
}

// The core POS lookup: scan -> exact-match resolve. Optionally enriched with
// the item's stock quantity at one warehouse (the cashier's own), so the POS
// screen doesn't need a second round trip per scan. Scoped to the caller's
// accessible BUs directly in the query (findByBarcodeInBuIds) — necessary
// now that barcode is only unique PER bu_id (2026-09-14 fix), so an unscoped
// lookup could otherwise return a completely different business's item.
//
// A barcode may belong to one of the item's units instead (scanning a DUS): then the item is returned
// with scanned_unit set, so the cashier's line starts as 1 DUS at the DUS price.
export async function getItemByBarcode(db, barcode, warehouseId, buIds = null) {
  let item = await repository.findByBarcodeInBuIds(db, barcode, buIds);
  let scannedUnit = null;
  if (!item) {
    scannedUnit = await unitsRepository.findByBarcodeInBuIds(db, barcode, buIds);
    if (scannedUnit) item = await repository.findById(db, scannedUnit.item_id);
  }
  if (!item) throw new NotFoundError(`No item found for barcode "${barcode}"`);
  await withUnitsOne(db, item);

  const result = { ...item, scanned_unit: scannedUnit };
  if (!warehouseId) return { data: result };

  const quantity = await stocksRepository.getQuantity(db, warehouseId, item.id);
  return { data: { ...result, stock: { warehouse_id: Number(warehouseId), quantity } } };
}

export async function searchItems(db, query, buIds = null) {
  const { page, per_page, offset } = parsePagination(query);
  const [data, total] = await Promise.all([
    repository.search(db, query.q, { limit: per_page, offset, buIds }),
    repository.countSearch(db, query.q, buIds)
  ]);
  return { data: await withUnits(db, data), meta: { page, per_page, total } };
}

export async function listItemStocks(db, id, query, buIds = null) {
  const existing = await repository.findById(db, id);
  if (!existing) throw new NotFoundError(`Item ${id} not found`);
  assertRowInScope(existing, buIds, 'item');

  const { page, per_page, offset } = parsePagination(query);
  const warehouseId = query.warehouse_id ?? null;
  const [data, total] = await Promise.all([
    repository.findStocksByItem(db, id, { warehouseId, limit: per_page, offset }),
    repository.countStocksByItem(db, id, warehouseId)
  ]);
  return { data, meta: { page, per_page, total } };
}

export async function getItemCost(db, id, query, buIds = null) {
  const existing = await repository.findById(db, id);
  if (!existing) throw new NotFoundError(`Item ${id} not found`);
  assertRowInScope(existing, buIds, 'item');

  const summary = await repository.costSummary(db, id, query.warehouse_id);
  return { data: summary };
}

export async function getItemCostHistory(db, id, query, buIds = null) {
  const existing = await repository.findById(db, id);
  if (!existing) throw new NotFoundError(`Item ${id} not found`);
  assertRowInScope(existing, buIds, 'item');

  const { page, per_page, offset } = parsePagination(query);
  const [data, total] = await Promise.all([
    repository.findCostHistory(db, id, query.warehouse_id, { limit: per_page, offset }),
    repository.countCostHistory(db, id, query.warehouse_id)
  ]);
  return { data, meta: { page, per_page, total } };
}

// ---- Units ----------------------------------------------------------------------------------------

async function loadLiveItem(db, itemId, buIds) {
  const item = await repository.findById(db, itemId);
  if (!item || item.deleted_at) throw new NotFoundError(`Item ${itemId} not found`);
  assertRowInScope(item, buIds, 'item');
  return item;
}

async function loadUnitOf(db, item, unitId) {
  const unit = await unitsRepository.findById(db, unitId);
  if (!unit || unit.deleted_at || Number(unit.item_id) !== Number(item.id)) {
    throw new NotFoundError(`Unit ${unitId} of item ${item.id} not found`);
  }
  return unit;
}

async function assertUnitNameFree(db, item, name, excludeUnitId = null) {
  if (name.trim().toUpperCase() === String(item.unit).trim().toUpperCase()) {
    throw new BadRequestError('UNIT_NAME_IS_BASE', `"${name}" is already the base unit of this item`);
  }
  const existing = await unitsRepository.findActiveByName(db, item.id, name);
  if (existing && Number(existing.id) !== Number(excludeUnitId)) {
    throw new ConflictError('UNIT_NAME_EXISTS', `Item already has a unit named "${name}"`);
  }
}

// A unit holding a fraction of a whole-quantity base unit (1.5 PCS) could never be sold whole.
function assertFactorFitsItem(item, factor) {
  if (!Boolean(Number(item.allow_decimal ?? 0)) && !Number.isInteger(Number(factor))) {
    throw new BadRequestError(
      'FACTOR_NOT_WHOLE',
      `Item "${item.sku}" only takes whole ${item.unit}; a unit must hold a whole number of them`
    );
  }
}

export async function createItemUnit(db, itemId, payload, buIds = null, userId = null) {
  const item = await loadLiveItem(db, itemId, buIds);
  if ((await unitsRepository.countActiveForItem(db, item.id)) >= MAX_UNITS_PER_ITEM) {
    throw new ConflictError('TOO_MANY_UNITS', `An item can have at most ${MAX_UNITS_PER_ITEM} extra units`);
  }
  await assertUnitNameFree(db, item, payload.name);
  assertFactorFitsItem(item, payload.conversion_factor);
  await assertBarcodeAvailable(db, payload.barcode, item.bu_id);

  const unit = await unitsRepository.create(db, item.id, payload, userId);
  return { data: unit };
}

// The conversion factor is frozen once any document line used the unit: "1 DUS" on an old invoice
// must keep meaning what it meant. To change it, delete the unit and add a new one.
export async function updateItemUnit(db, itemId, unitId, payload, buIds = null) {
  const item = await loadLiveItem(db, itemId, buIds);
  const unit = await loadUnitOf(db, item, unitId);
  if (payload.name !== unit.name) await assertUnitNameFree(db, item, payload.name, unit.id);
  if (Number(payload.conversion_factor) !== Number(unit.conversion_factor)) {
    if (await unitsRepository.isUsed(db, unit.id)) {
      throw new ConflictError(
        'UNIT_IN_USE',
        `Unit "${unit.name}" is already used on documents; its conversion factor can no longer change. Delete it and add a new unit instead.`
      );
    }
    assertFactorFitsItem(item, payload.conversion_factor);
  }
  if ((payload.barcode ?? null) !== (unit.barcode ?? null)) {
    await assertBarcodeAvailable(db, payload.barcode, item.bu_id, { excludeUnitId: unit.id });
  }

  const updated = await unitsRepository.update(db, unit.id, payload);
  return { data: updated };
}

// Soft delete: documents keep their own snapshot of the unit, so history still reads "2 DUS".
export async function deleteItemUnit(db, itemId, unitId, buIds = null) {
  const item = await loadLiveItem(db, itemId, buIds);
  const unit = await loadUnitOf(db, item, unitId);
  await unitsRepository.markDeleted(db, unit.id);
  return { data: { id: Number(unit.id), deleted: true } };
}
