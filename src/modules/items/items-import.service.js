import { BadRequestError } from '../../shared/errors/app-error.js';
import { withTransaction } from '../../shared/database/transaction.js';
import * as repository from './items.repository.js';
import * as warehousesRepository from '../warehouses/warehouses.repository.js';
import * as inboundsRepository from '../inventory/inbounds/inbounds.repository.js';
import * as stocksRepository from '../inventory/stocks/stocks.repository.js';
import * as stockMutationsRepository from '../inventory/stock-mutations/stock-mutations.repository.js';
import * as costLayersRepository from '../inventory/costing/cost-layers.repository.js';
import * as unitsRepository from './item-units.repository.js';
import { parseImportFile } from './items-import.parser.js';
import { UNIT_SLOTS, ALLOW_DECIMAL_HEADER, parseFlag } from './items-import.columns.js';
import { roundQty } from '../../shared/quantity.js';
import { MAX_UNITS_PER_ITEM } from './items.service.js';

// Indonesian thousands grouping: "1.800", "14.500", "1.000.000", "1.800,50". Number()
// would read "1.800" as 1.8, so it is rejected instead of guessed. A decimal item's quantity is
// written with a dot ("1.5" kg); exactly three digits after one dot ("1.500") stays ambiguous and
// is rejected, so write 1.5 instead.
const THOUSANDS_GROUPED = /^\d{1,3}(\.\d{3})+(,\d+)?$/;

// null/undefined/'' -> null ("not given"); anything else -> Number(...), which
// is NaN for genuine garbage input ("abc") so the caller can tell "absent"
// (defaults apply) apart from "present but invalid" (must be rejected).
function parseOptionalNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string' && THOUSANDS_GROUPED.test(value.trim())) return NaN;
  return Number(value);
}

// Appended to a number error so the uploader sees what was read and how to write it.
function numberHint(value) {
  if (value === null || value === undefined || value === '') return '';
  return ` (got "${value}" — write plain digits such as 1800, without thousands separators or "Rp")`;
}

// Read-only validation pass — every DB call here is a plain read, so a file
// that fails validation never has a chance to write anything (2026-09-14
// decision: reject the whole import if ANY row is wrong, nothing partial).
async function validateRows(db, rawRows, buId) {
  const errors = [];
  const normalizedRows = [];
  const warehouseCache = new Map();
  const skusSeen = new Set();
  // Every barcode in the file (base and unit) -> the row/column that claimed it first: a scan must
  // resolve to exactly one item+unit, so the file may not give one barcode twice either.
  const barcodesSeen = new Map();

  for (const [index, raw] of rawRows.entries()) {
    const rowNumber = index + 2; // +1 for 0-index, +1 for the header row itself
    const fail = (message) => errors.push({ row: rowNumber, message });

    const sku = String(raw.sku ?? '').trim();
    const name = String(raw.name ?? '').trim();
    const unit = String(raw.unit ?? '').trim();
    const barcode = raw.barcode != null && String(raw.barcode).trim() !== '' ? String(raw.barcode).trim() : null;
    const warehouseCode = raw.warehouse_code != null ? String(raw.warehouse_code).trim() : '';

    if (!sku) fail('sku is required');
    if (!name) fail('name is required');
    if (!unit) fail('unit is required');

    // One row per SKU only (2026-09-14 scope decision) — a business that
    // wants the same item stocked at two warehouses runs two import files,
    // or stocks the second warehouse via the normal /api/inbounds flow.
    // Merging multiple rows per SKU is a real feature but adds enough
    // ambiguity (which row's name/unit/etc. wins?) to be its own follow-up.
    if (sku) {
      if (skusSeen.has(sku)) fail(`duplicate sku "${sku}" — each sku may appear at most once per import`);
      skusSeen.add(sku);
    }

    const existingItem = sku ? await repository.findBySkuInBu(db, sku, buId) : null;
    const existingUnits = existingItem ? ((await unitsRepository.findActiveByItemIds(db, [Number(existingItem.id)])) ?? []) : [];

    // boleh_desimal: blank keeps what the item already has (new items: whole numbers only).
    const flag = parseFlag(raw[ALLOW_DECIMAL_HEADER]);
    if (flag === undefined) fail(`${ALLOW_DECIMAL_HEADER} must be "ya" or "tidak" (got "${raw[ALLOW_DECIMAL_HEADER]}")`);
    const wasDecimal = Boolean(Number(existingItem?.allow_decimal ?? 0));
    const allowDecimal = flag ?? wasDecimal;
    if (existingItem && wasDecimal && !allowDecimal && (await repository.hasFractionalStock(db, existingItem.id))) {
      fail(`${ALLOW_DECIMAL_HEADER} cannot be switched off: item "${sku}" still has a fractional quantity in stock`);
    }

    // Quantities follow the item's allow_decimal: whole numbers, or up to 3 decimals (kg, liter).
    const isValidQuantity = (value) =>
      Number.isFinite(value) && value >= 0 && (allowDecimal ? roundQty(value) === value : Number.isInteger(value));
    const quantityRule = allowDecimal ? 'a non-negative number with at most 3 decimals' : 'a non-negative whole number';

    const minStock = parseOptionalNumber(raw.min_stock) ?? 0;
    if (!isValidQuantity(minStock)) fail(`min_stock must be ${quantityRule}${numberHint(raw.min_stock)}`);

    const sellingPrice = parseOptionalNumber(raw.selling_price) ?? 0;
    if (Number.isNaN(sellingPrice) || sellingPrice < 0) {
      fail(`selling_price must be a non-negative number${numberHint(raw.selling_price)}`);
    }

    let warehouseId = null;
    const quantity = parseOptionalNumber(raw.quantity) ?? 0;
    const unitCost = parseOptionalNumber(raw.unit_cost);

    if (warehouseCode) {
      if (!warehouseCache.has(warehouseCode)) {
        warehouseCache.set(warehouseCode, await warehousesRepository.findByCode(db, warehouseCode));
      }
      const warehouse = warehouseCache.get(warehouseCode);
      if (!warehouse) {
        fail(`warehouse_code "${warehouseCode}" not found`);
      } else if (Number(warehouse.bu_id) !== Number(buId)) {
        fail(`warehouse_code "${warehouseCode}" does not belong to your business unit`);
      } else {
        warehouseId = warehouse.id;
      }

      if (!isValidQuantity(quantity)) fail(`quantity must be ${quantityRule}${numberHint(raw.quantity)}`);
      // Number.isNaN(quantity): a badly written quantity must not hide a badly written unit_cost.
      if ((quantity > 0 || Number.isNaN(quantity)) && (unitCost == null || Number.isNaN(unitCost) || unitCost < 0)) {
        fail(`unit_cost is required and must be a non-negative number when quantity > 0${numberHint(raw.unit_cost)}`);
      }
    } else if (raw.quantity != null && String(raw.quantity).trim() !== '') {
      fail('quantity given without a warehouse_code');
    }

    // ---- Extra units (satuan_2..satuan_4) ----
    const units = [];
    const namesInRow = new Set([unit.toUpperCase()]);
    for (const n of UNIT_SLOTS) {
      const unitName = String(raw[`satuan_${n}`] ?? '').trim();
      const factorRaw = raw[`isi_${n}`];
      const unitBarcode = raw[`barcode_${n}`] != null && String(raw[`barcode_${n}`]).trim() !== '' ? String(raw[`barcode_${n}`]).trim() : null;
      const priceRaw = raw[`harga_${n}`];
      const filled = (value) => value != null && String(value).trim() !== '';

      if (!unitName) {
        if (filled(factorRaw) || unitBarcode || filled(priceRaw)) fail(`isi_${n}/barcode_${n}/harga_${n} given without satuan_${n}`);
        continue;
      }
      if (namesInRow.has(unitName.toUpperCase())) {
        fail(unitName.toUpperCase() === unit.toUpperCase()
          ? `satuan_${n} "${unitName}" is already the base unit (unit)`
          : `satuan_${n} "${unitName}" appears twice in this row`);
        continue;
      }
      namesInRow.add(unitName.toUpperCase());
      if (unitName.length > 20) fail(`satuan_${n} "${unitName}" is too long (at most 20 characters)`);
      if (unitBarcode && unitBarcode.length > 64) fail(`barcode_${n} is too long (at most 64 characters)`);

      const factor = parseOptionalNumber(factorRaw);
      if (factor == null) {
        fail(`isi_${n} is required for satuan_${n} "${unitName}"`);
      } else if (!Number.isFinite(factor) || factor <= 1 || factor > 99999999 || roundQty(factor) !== factor) {
        // Same rule as POST /items/:id/units: the base unit is the smallest, so a unit holds more than 1.
        fail(`isi_${n} must be more than 1 (how many ${unit || 'base units'} one ${unitName} holds), at most 3 decimals${numberHint(factorRaw)}`);
      } else if (!allowDecimal && !Number.isInteger(factor)) {
        fail(`isi_${n} must be a whole number: item "${sku}" only takes whole ${unit}${numberHint(factorRaw)}`);
      }

      const price = parseOptionalNumber(priceRaw);
      if (price != null && (Number.isNaN(price) || price < 0)) {
        fail(`harga_${n} must be a non-negative number${numberHint(priceRaw)}`);
      }

      const existingUnit = existingUnits.find((u) => String(u.name).toUpperCase() === unitName.toUpperCase()) ?? null;
      // "1 DUS" on an old document must keep meaning what it meant (same rule as PUT /items/:id/units).
      if (existingUnit && factor != null && Number(existingUnit.conversion_factor) !== factor && (await unitsRepository.isUsed(db, existingUnit.id))) {
        fail(`isi_${n}: unit "${unitName}" is already used on documents, its conversion (${Number(existingUnit.conversion_factor)}) can no longer change`);
      }

      units.push({
        column: `barcode_${n}`,
        existing_id: existingUnit?.id ?? null,
        name: unitName,
        conversion_factor: factor,
        barcode: unitBarcode,
        selling_price: price == null || Number.isNaN(price) ? null : price
      });
    }

    const keptUnits = existingUnits.filter((u) => !units.some((listed) => Number(listed.existing_id) === Number(u.id)));
    if (keptUnits.length + units.length > MAX_UNITS_PER_ITEM) {
      fail(`an item can have at most ${MAX_UNITS_PER_ITEM} extra units (it already has ${existingUnits.map((u) => u.name).join(', ')})`);
    }

    // ---- Barcodes: unique across items.barcode and item_units.barcode, in the BU and in this file ----
    const claims = [
      ...(barcode ? [{ column: 'barcode', barcode, unitName: null }] : []),
      ...units.filter((u) => u.barcode).map((u) => ({ column: u.column, barcode: u.barcode, unitName: u.name }))
    ];
    for (const claim of claims) {
      const first = barcodesSeen.get(claim.barcode);
      if (first) {
        fail(`${claim.column} "${claim.barcode}" is already used in this file (row ${first.row}, ${first.column})`);
        continue;
      }
      barcodesSeen.set(claim.barcode, { row: rowNumber, column: claim.column });

      // Scoped per bu_id (2026-09-14 fix) — same reasoning as findBySkuInBu.
      const itemOwner = await repository.findByBarcodeInBu(db, claim.barcode, buId);
      const unitOwner = await unitsRepository.findByBarcodeInBu(db, claim.barcode, buId);
      const ownItem = (owner) => existingItem && Number(owner.id) === Number(existingItem.id);
      // The item's own barcodes may move around inside it, as long as the file frees the old spot:
      // its base barcode, or one of its units that this row lists with a different barcode.
      const itemTaken = itemOwner && !(ownItem(itemOwner) && (claim.unitName == null || barcode !== claim.barcode));
      const unitTaken =
        unitOwner &&
        !(
          existingItem &&
          Number(unitOwner.item_id) === Number(existingItem.id) &&
          (String(unitOwner.name).toUpperCase() === String(claim.unitName ?? '').toUpperCase() ||
            units.some((u) => Number(u.existing_id) === Number(unitOwner.id) && u.barcode !== claim.barcode))
        );
      if (itemTaken || unitTaken) {
        fail(`${claim.column} "${claim.barcode}" is already assigned to another item or unit in this business unit`);
      }
    }

    normalizedRows.push({
      row: rowNumber,
      sku,
      barcode,
      name,
      unit,
      allow_decimal: allowDecimal,
      min_stock: minStock,
      selling_price: sellingPrice,
      warehouse_id: warehouseId,
      quantity: warehouseId ? quantity : 0,
      unit_cost: unitCost ?? 0,
      units
    });
  }

  return { errors, normalizedRows };
}

// Bulk item + initial-stock import (2026-09-14). Confirmed design: CSV and
// .xlsx both supported, an existing sku (within the caller's own bu_id — see
// the 202609140001 migration fixing sku uniqueness to be per-BU) is updated
// rather than rejected, and ANY row failing validation rejects the entire
// file — nothing is written unless everything checks out.
//
// Stock is deliberately injected via a real, already-COMPLETED inbound
// document (one per warehouse touched) rather than writing stocks/cost-layer
// rows by hand — that's the exact same mechanism inbounds.service.js's
// completeInbound() uses, so FIFO valuation stays correct and the import
// shows up in the ordinary /api/inbounds history as "how did this stock get
// here" instead of an unexplained quantity jump.
export async function importItems(pool, file, { userId = null, buId = null, assertCanAdd = null }) {
  if (buId == null) {
    throw new BadRequestError(
      'BU_REQUIRED',
      'Item import requires a caller with a home business unit (admin-bu/purchasing) — super-admin must use the regular per-item endpoints'
    );
  }

  const rawRows = await parseImportFile(file.buffer, { filename: file.filename, mimetype: file.mimetype });
  const { errors, normalizedRows } = await validateRows(pool, rawRows, buId);

  if (errors.length > 0) {
    throw new BadRequestError(
      'IMPORT_VALIDATION_FAILED',
      `${errors.length} row(s) failed validation — nothing was imported`,
      errors
    );
  }

  // Plan quota (subscriptions): only SKUs that do not exist yet in this BU add to the item count.
  if (assertCanAdd) {
    const uniqueSkus = [...new Set(normalizedRows.map((row) => row.sku))];
    let newSkus = 0;
    for (const sku of uniqueSkus) {
      if (!(await repository.findBySkuInBu(pool, sku, buId))) newSkus += 1;
    }
    await assertCanAdd(newSkus);
  }

  const result = await withTransaction(pool, async (connection) => {
    const itemIdBySku = new Map();
    let itemsCreated = 0;
    let itemsUpdated = 0;
    let unitsCreated = 0;
    let unitsUpdated = 0;

    for (const row of normalizedRows) {
      const existing = await repository.findBySkuInBu(connection, row.sku, buId);
      const payload = {
        sku: row.sku,
        barcode: row.barcode,
        name: row.name,
        unit: row.unit,
        allow_decimal: row.allow_decimal,
        min_stock: row.min_stock,
        selling_price: row.selling_price,
        bu_id: buId
      };

      if (existing) {
        await repository.update(connection, existing.id, payload);
        itemIdBySku.set(row.sku, existing.id);
        itemsUpdated += 1;
      } else {
        const created = await repository.create(connection, payload, userId);
        itemIdBySku.set(row.sku, created.id);
        itemsCreated += 1;
      }

      // Units the row lists are added or updated (matched by name); units it leaves out are kept.
      for (const unit of row.units) {
        const unitPayload = {
          name: unit.name,
          conversion_factor: unit.conversion_factor,
          barcode: unit.barcode,
          selling_price: unit.selling_price
        };
        if (unit.existing_id) {
          await unitsRepository.update(connection, unit.existing_id, unitPayload);
          unitsUpdated += 1;
        } else {
          await unitsRepository.create(connection, itemIdBySku.get(row.sku), unitPayload, userId);
          unitsCreated += 1;
        }
      }
    }

    // One inbound document per warehouse touched, not per row — a business
    // stocking 50 items into one warehouse gets one inbound with 50 lines,
    // not 50 separate documents.
    const detailsByWarehouse = new Map();
    for (const row of normalizedRows) {
      if (!row.warehouse_id || row.quantity <= 0) continue;
      if (!detailsByWarehouse.has(row.warehouse_id)) detailsByWarehouse.set(row.warehouse_id, []);
      detailsByWarehouse.get(row.warehouse_id).push({
        item_id: itemIdBySku.get(row.sku),
        quantity: row.quantity,
        unit_price: row.unit_cost
      });
    }

    const inboundIds = [];
    const today = new Date().toISOString().slice(0, 10);
    for (const [warehouseId, details] of detailsByWarehouse) {
      const transactionId = await inboundsRepository.insertHeader(
        connection,
        { warehouse_id: warehouseId, contact_id: null, transaction_date: today, notes: 'Initial stock from item import' },
        userId
      );
      await inboundsRepository.insertDetails(connection, transactionId, details);

      for (const detail of details) {
        await stocksRepository.ensureRow(connection, warehouseId, detail.item_id);
        await stocksRepository.lockRow(connection, warehouseId, detail.item_id);

        const totalCost = (detail.quantity * Number(detail.unit_price)).toFixed(2);
        const mutationId = await stockMutationsRepository.create(connection, {
          warehouse_id: warehouseId,
          item_id: detail.item_id,
          type: 'IN',
          direction: 'IN',
          quantity: detail.quantity,
          total_cost: totalCost,
          source_type: 'INVENTORY_TRANSACTION',
          source_id: transactionId,
          inventory_transaction_id: transactionId
        });
        await costLayersRepository.create(connection, {
          warehouse_id: warehouseId,
          item_id: detail.item_id,
          source_stock_mutation_id: mutationId,
          quantity_received: detail.quantity,
          quantity_remaining: detail.quantity,
          unit_cost: detail.unit_price
        });
        await stocksRepository.increment(connection, warehouseId, detail.item_id, detail.quantity);
      }

      await inboundsRepository.markCompleted(connection, transactionId, userId);
      inboundIds.push(transactionId);
    }

    return {
      rows_processed: normalizedRows.length,
      items_created: itemsCreated,
      items_updated: itemsUpdated,
      units_created: unitsCreated,
      units_updated: unitsUpdated,
      warehouses_stocked: detailsByWarehouse.size,
      inbound_ids: inboundIds
    };
  });

  return { data: result };
}
