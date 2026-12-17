import * as repository from './items.repository.js';
import * as warehousesRepository from '../warehouses/warehouses.repository.js';
import * as unitsRepository from './item-units.repository.js';
import { buildFileBuffer } from './items-export.file.js';
import { UNIT_HEADERS, ALLOW_DECIMAL_HEADER, flagLabel, unitColumns } from './items-import.columns.js';

// Exactly the columns items-import.parser.js recognizes — a filled-in
// template is a valid import file with zero edits needed to the header row.
// The unit columns go last: most files only fill the first ones.
const TEMPLATE_HEADERS = [
  'sku', 'barcode', 'name', 'unit', ALLOW_DECIMAL_HEADER, 'min_stock', 'selling_price',
  'warehouse_code', 'quantity', 'unit_cost', ...UNIT_HEADERS
];

// Deliberately WITHOUT `quantity`/`unit_cost` — see items-export.service.js's
// exportItems() comment below for why re-importing an unedited export must
// never silently double stock.
const ITEM_HEADERS = ['sku', 'barcode', 'name', 'unit', ALLOW_DECIMAL_HEADER, 'min_stock', 'selling_price'];
const EXPORT_HEADERS_ALL_WAREHOUSES = [...ITEM_HEADERS, ...UNIT_HEADERS];
const EXPORT_HEADERS_ONE_WAREHOUSE = [...ITEM_HEADERS, 'warehouse_code', 'current_quantity', ...UNIT_HEADERS];

export async function buildImportTemplate(format = 'csv') {
  return buildFileBuffer(format, TEMPLATE_HEADERS, []);
}

function toRow(item, units) {
  return {
    sku: item.sku,
    barcode: item.barcode ?? '',
    name: item.name,
    unit: item.unit,
    [ALLOW_DECIMAL_HEADER]: flagLabel(item.allow_decimal),
    min_stock: item.min_stock,
    selling_price: item.selling_price,
    ...unitColumns(units)
  };
}

// Extra units of the exported items, smallest first, so re-importing the file keeps them.
async function unitsByItem(db, items) {
  const units = (await unitsRepository.findActiveByItemIds(db, items.map((item) => Number(item.id)))) ?? [];
  const map = new Map();
  for (const unit of units) {
    const key = Number(unit.item_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(unit);
  }
  return map;
}

// Export is for bulk-editing MASTER DATA and re-importing safely — NOT for
// round-tripping stock. That's why the export never uses the column names
// `quantity`/`unit_cost` that items-import.service.js actually acts on:
// re-uploading an unedited export would otherwise silently create ANOTHER
// inbound for whatever quantity was exported, double-counting stock. Current
// stock is still shown (as `current_quantity`, informational only) when a
// single warehouse is requested — the importer simply doesn't recognize that
// column name, so it's inert on re-import.
export async function exportItems(db, { buIds, warehouseId = null, format = 'csv' }) {
  if (warehouseId) {
    const [warehouse, items] = await Promise.all([
      warehousesRepository.findById(db, warehouseId),
      repository.findAllWithStockAtWarehouse(db, warehouseId, buIds)
    ]);
    const units = await unitsByItem(db, items);
    const rows = items.map((item) => ({
      ...toRow(item, units.get(Number(item.id))),
      warehouse_code: warehouse?.code ?? '',
      current_quantity: item.quantity
    }));
    return buildFileBuffer(format, EXPORT_HEADERS_ONE_WAREHOUSE, rows);
  }

  // No pagination — an export is meant to capture everything in one file.
  const items = await repository.findAll(db, { limit: 100000, offset: 0, buIds });
  const units = await unitsByItem(db, items);
  return buildFileBuffer(
    format,
    EXPORT_HEADERS_ALL_WAREHOUSES,
    items.map((item) => toRow(item, units.get(Number(item.id))))
  );
}
