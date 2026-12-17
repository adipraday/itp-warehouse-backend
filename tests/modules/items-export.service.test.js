import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as repository from '../../src/modules/items/items.repository.js';
import * as warehousesRepository from '../../src/modules/warehouses/warehouses.repository.js';
import * as unitsRepository from '../../src/modules/items/item-units.repository.js';
import { buildImportTemplate, exportItems } from '../../src/modules/items/items-export.service.js';

vi.mock('../../src/modules/items/items.repository.js');
vi.mock('../../src/modules/warehouses/warehouses.repository.js');
vi.mock('../../src/modules/items/item-units.repository.js');

const UNIT_HEADERS =
  'satuan_2,isi_2,barcode_2,harga_2,satuan_3,isi_3,barcode_3,harga_3,satuan_4,isi_4,barcode_4,harga_4';
const NO_UNITS = ',,,,,,,,,,,,';

const fakeDb = {};

describe('buildImportTemplate', () => {
  it('produces a header-only file matching the columns items-import.parser.js recognizes', async () => {
    const file = await buildImportTemplate('csv');

    expect(file.buffer.toString('utf8')).toBe(
      `sku,barcode,name,unit,boleh_desimal,min_stock,selling_price,warehouse_code,quantity,unit_cost,${UNIT_HEADERS}\n`
    );
  });

  it('supports xlsx format too', async () => {
    const file = await buildImportTemplate('xlsx');

    expect(file.extension).toBe('xlsx');
  });
});

describe('exportItems', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    unitsRepository.findActiveByItemIds.mockResolvedValue([]);
  });

  it('without warehouse_id: one row per item, master-data columns only (no quantity/unit_cost)', async () => {
    repository.findAll.mockResolvedValue([
      { id: 1, sku: 'SKU-1', barcode: null, name: 'Router', unit: 'pcs', min_stock: 5, selling_price: '150000.00' }
    ]);

    const file = await exportItems(fakeDb, { buIds: [13] });

    const text = file.buffer.toString('utf8');
    expect(text).toBe(
      `sku,barcode,name,unit,boleh_desimal,min_stock,selling_price,${UNIT_HEADERS}\nSKU-1,,Router,pcs,tidak,5,150000.00${NO_UNITS}\n`
    );
    expect(warehousesRepository.findById).not.toHaveBeenCalled();
  });

  it('passes buIds through to findAll (BU-scoped, unpaginated)', async () => {
    repository.findAll.mockResolvedValue([]);

    await exportItems(fakeDb, { buIds: [13] });

    expect(repository.findAll).toHaveBeenCalledWith(fakeDb, { limit: 100000, offset: 0, buIds: [13] });
  });

  it('with warehouse_id: includes warehouse_code and current_quantity, never quantity/unit_cost', async () => {
    warehousesRepository.findById.mockResolvedValue({ id: 1, code: 'WH-PUSAT' });
    repository.findAllWithStockAtWarehouse.mockResolvedValue([
      { id: 1, sku: 'SKU-1', barcode: '111', name: 'Router', unit: 'pcs', min_stock: 5, selling_price: '150000.00', quantity: 20 }
    ]);

    const file = await exportItems(fakeDb, { buIds: [13], warehouseId: 1 });

    const text = file.buffer.toString('utf8');
    expect(text).toBe(
      `sku,barcode,name,unit,boleh_desimal,min_stock,selling_price,warehouse_code,current_quantity,${UNIT_HEADERS}\n` +
        `SKU-1,111,Router,pcs,tidak,5,150000.00,WH-PUSAT,20${NO_UNITS}\n`
    );
    expect(text).not.toContain('unit_cost');
    expect(repository.findAllWithStockAtWarehouse).toHaveBeenCalledWith(fakeDb, 1, [13]);
  });

  it('an unedited per-warehouse export round-trips safely — the importer never recognizes "current_quantity"', async () => {
    // Documents the actual safety property: items-import.parser.js's required
    // headers (sku, name, unit) are present, but "current_quantity" is not
    // "quantity", so importing this file back verbatim adds NO new stock.
    warehousesRepository.findById.mockResolvedValue({ id: 1, code: 'WH-PUSAT' });
    repository.findAllWithStockAtWarehouse.mockResolvedValue([
      { id: 1, sku: 'SKU-1', barcode: null, name: 'Router', unit: 'pcs', min_stock: 5, selling_price: '150000.00', quantity: 20 }
    ]);

    const file = await exportItems(fakeDb, { buIds: [13], warehouseId: 1 });
    const headers = file.buffer.toString('utf8').split('\n')[0].split(',');

    expect(headers).not.toContain('quantity');
    expect(headers).not.toContain('unit_cost');
  });

  it('writes the boleh_desimal flag and the extra units smallest first, so a re-import keeps them', async () => {
    repository.findAll.mockResolvedValue([
      { id: 1, sku: 'MIE', barcode: '899', name: 'Mie', unit: 'PCS', allow_decimal: 0, min_stock: 5, selling_price: '3500.00' },
      { id: 2, sku: 'GULA', barcode: null, name: 'Gula', unit: 'kg', allow_decimal: 1, min_stock: 2.5, selling_price: '17000.00' }
    ]);
    unitsRepository.findActiveByItemIds.mockResolvedValue([
      { id: 10, item_id: 1, name: 'PAK', conversion_factor: 6, barcode: null, selling_price: null },
      { id: 11, item_id: 1, name: 'DUS', conversion_factor: 24, barcode: '899-DUS', selling_price: '80000.00' }
    ]);

    const file = await exportItems(fakeDb, { buIds: [13] });

    const lines = file.buffer.toString('utf8').trim().split('\n');
    expect(lines[1]).toBe('MIE,899,Mie,PCS,tidak,5,3500.00,PAK,6,,,DUS,24,899-DUS,80000.00,,,,');
    expect(lines[2]).toBe(`GULA,,Gula,kg,ya,2.5,17000.00${NO_UNITS}`);
    expect(unitsRepository.findActiveByItemIds).toHaveBeenCalledWith(fakeDb, [1, 2]);
  });
});
