import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as repository from '../../src/modules/items/items.repository.js';
import * as warehousesRepository from '../../src/modules/warehouses/warehouses.repository.js';
import * as inboundsRepository from '../../src/modules/inventory/inbounds/inbounds.repository.js';
import * as stocksRepository from '../../src/modules/inventory/stocks/stocks.repository.js';
import * as stockMutationsRepository from '../../src/modules/inventory/stock-mutations/stock-mutations.repository.js';
import * as costLayersRepository from '../../src/modules/inventory/costing/cost-layers.repository.js';
import * as unitsRepository from '../../src/modules/items/item-units.repository.js';
import { importItems } from '../../src/modules/items/items-import.service.js';

vi.mock('../../src/modules/items/items.repository.js');
vi.mock('../../src/modules/items/item-units.repository.js');
vi.mock('../../src/modules/warehouses/warehouses.repository.js');
vi.mock('../../src/modules/inventory/inbounds/inbounds.repository.js');
vi.mock('../../src/modules/inventory/stocks/stocks.repository.js');
vi.mock('../../src/modules/inventory/stock-mutations/stock-mutations.repository.js');
vi.mock('../../src/modules/inventory/costing/cost-layers.repository.js');
vi.mock('../../src/shared/database/transaction.js', () => ({
  withTransaction: vi.fn((pool, work) => work({}))
}));

const fakePool = {};
const BU_ID = 13;

function csvFile(text, filename = 'items.csv') {
  return { buffer: Buffer.from(text, 'utf8'), filename, mimetype: 'text/csv' };
}

describe('importItems', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    repository.findByBarcodeInBu.mockResolvedValue(null);
    repository.findBySkuInBu.mockResolvedValue(null);
    repository.hasFractionalStock.mockResolvedValue(false);
    unitsRepository.findActiveByItemIds.mockResolvedValue([]);
    unitsRepository.findByBarcodeInBu.mockResolvedValue(null);
    unitsRepository.isUsed.mockResolvedValue(false);
  });

  it('throws BU_REQUIRED when the caller has no home business unit', async () => {
    await expect(
      importItems(fakePool, csvFile('sku,name,unit\nSKU-1,Router,pcs\n'), { userId: 1, buId: null })
    ).rejects.toMatchObject({ statusCode: 400, code: 'BU_REQUIRED' });
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('rejects the whole file (no writes at all) when any row fails validation', async () => {
    const file = csvFile('sku,name,unit\nSKU-1,Router,pcs\n,Missing SKU,pcs\n');

    await expect(importItems(fakePool, file, { userId: 1, buId: BU_ID })).rejects.toMatchObject({
      statusCode: 400,
      code: 'IMPORT_VALIDATION_FAILED',
      details: [{ row: 3, message: 'sku is required' }]
    });
    expect(repository.create).not.toHaveBeenCalled();
    expect(repository.update).not.toHaveBeenCalled();
  });

  it('rejects a duplicate sku within the same file', async () => {
    const file = csvFile('sku,name,unit\nSKU-1,Router,pcs\nSKU-1,Router lagi,pcs\n');

    await expect(importItems(fakePool, file, { userId: 1, buId: BU_ID })).rejects.toMatchObject({
      code: 'IMPORT_VALIDATION_FAILED',
      details: [{ row: 3, message: 'duplicate sku "SKU-1" — each sku may appear at most once per import' }]
    });
  });

  it('rejects quantity given without a warehouse_code', async () => {
    const file = csvFile('sku,name,unit,quantity\nSKU-1,Router,pcs,10\n');

    await expect(importItems(fakePool, file, { userId: 1, buId: BU_ID })).rejects.toMatchObject({
      details: [{ row: 2, message: 'quantity given without a warehouse_code' }]
    });
  });

  it('rejects an unknown warehouse_code', async () => {
    warehousesRepository.findByCode.mockResolvedValue(null);
    const file = csvFile('sku,name,unit,warehouse_code,quantity,unit_cost\nSKU-1,Router,pcs,WH-X,10,50000\n');

    await expect(importItems(fakePool, file, { userId: 1, buId: BU_ID })).rejects.toMatchObject({
      details: [{ row: 2, message: 'warehouse_code "WH-X" not found' }]
    });
  });

  it('rejects a warehouse_code belonging to a DIFFERENT business unit', async () => {
    warehousesRepository.findByCode.mockResolvedValue({ id: 5, code: 'WH-X', bu_id: 99 });
    const file = csvFile('sku,name,unit,warehouse_code,quantity,unit_cost\nSKU-1,Router,pcs,WH-X,10,50000\n');

    await expect(importItems(fakePool, file, { userId: 1, buId: BU_ID })).rejects.toMatchObject({
      details: [{ row: 2, message: 'warehouse_code "WH-X" does not belong to your business unit' }]
    });
  });

  it('requires unit_cost when quantity > 0', async () => {
    warehousesRepository.findByCode.mockResolvedValue({ id: 5, code: 'WH-X', bu_id: BU_ID });
    const file = csvFile('sku,name,unit,warehouse_code,quantity\nSKU-1,Router,pcs,WH-X,10\n');

    await expect(importItems(fakePool, file, { userId: 1, buId: BU_ID })).rejects.toMatchObject({
      details: [{ row: 2, message: 'unit_cost is required and must be a non-negative number when quantity > 0' }]
    });
  });

  it('rejects a barcode already assigned to a different item', async () => {
    repository.findByBarcodeInBu.mockResolvedValue({ id: 999, barcode: '111' });
    const file = csvFile('sku,barcode,name,unit\nSKU-1,111,Router,pcs\n');

    await expect(importItems(fakePool, file, { userId: 1, buId: BU_ID })).rejects.toMatchObject({
      details: [{ row: 2, message: 'barcode "111" is already assigned to another item or unit in this business unit' }]
    });
  });

  it('allows a barcode that already belongs to the SAME item being updated', async () => {
    repository.findByBarcodeInBu.mockResolvedValue({ id: 42, barcode: '111' });
    repository.findBySkuInBu.mockResolvedValue({ id: 42, sku: 'SKU-1' });
    repository.update.mockResolvedValue({ id: 42 });
    const file = csvFile('sku,barcode,name,unit\nSKU-1,111,Router,pcs\n');

    await expect(importItems(fakePool, file, { userId: 1, buId: BU_ID })).resolves.toBeDefined();
  });

  it('creates new items and skips stock injection when no warehouse_code is given', async () => {
    repository.create.mockResolvedValue({ id: 1 });
    const file = csvFile('sku,name,unit\nSKU-1,Router,pcs\nSKU-2,Switch,pcs\n');

    const result = await importItems(fakePool, file, { userId: 7, buId: BU_ID });

    expect(repository.create).toHaveBeenCalledTimes(2);
    expect(repository.create).toHaveBeenCalledWith(
      {},
      { sku: 'SKU-1', barcode: null, name: 'Router', unit: 'pcs', allow_decimal: false, min_stock: 0, selling_price: 0, bu_id: BU_ID },
      7
    );
    expect(inboundsRepository.insertHeader).not.toHaveBeenCalled();
    expect(result.data).toMatchObject({ items_created: 2, items_updated: 0, warehouses_stocked: 0, rows_processed: 2 });
  });

  it('updates an existing item (matched by sku within the caller\'s bu_id) instead of creating a duplicate', async () => {
    repository.findBySkuInBu.mockResolvedValue({ id: 10, sku: 'SKU-1' });
    repository.update.mockResolvedValue({ id: 10 });
    const file = csvFile('sku,name,unit\nSKU-1,Router Baru,pcs\n');

    const result = await importItems(fakePool, file, { userId: 1, buId: BU_ID });

    expect(repository.update).toHaveBeenCalledWith(
      {},
      10,
      { sku: 'SKU-1', barcode: null, name: 'Router Baru', unit: 'pcs', allow_decimal: false, min_stock: 0, selling_price: 0, bu_id: BU_ID }
    );
    expect(repository.create).not.toHaveBeenCalled();
    expect(result.data.items_updated).toBe(1);
  });

  it('creates one completed inbound per warehouse and posts stock/cost-layer/mutation for each line', async () => {
    warehousesRepository.findByCode.mockResolvedValue({ id: 5, code: 'WH-PUSAT', bu_id: BU_ID });
    repository.create.mockResolvedValueOnce({ id: 101 }).mockResolvedValueOnce({ id: 102 });
    inboundsRepository.insertHeader.mockResolvedValue(500);
    stockMutationsRepository.create.mockResolvedValue(900);

    const file = csvFile(
      'sku,name,unit,warehouse_code,quantity,unit_cost\n' +
        'SKU-1,Router,pcs,WH-PUSAT,10,50000\n' +
        'SKU-2,Switch,pcs,WH-PUSAT,5,30000\n'
    );

    const result = await importItems(fakePool, file, { userId: 7, buId: BU_ID });

    expect(inboundsRepository.insertHeader).toHaveBeenCalledTimes(1); // one warehouse -> one document
    expect(inboundsRepository.insertDetails).toHaveBeenCalledWith(
      {},
      500,
      [
        { item_id: 101, quantity: 10, unit_price: 50000 },
        { item_id: 102, quantity: 5, unit_price: 30000 }
      ]
    );
    expect(stocksRepository.ensureRow).toHaveBeenCalledWith({}, 5, 101);
    expect(stockMutationsRepository.create).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ warehouse_id: 5, item_id: 101, quantity: 10, source_type: 'INVENTORY_TRANSACTION', inventory_transaction_id: 500 })
    );
    expect(costLayersRepository.create).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ warehouse_id: 5, item_id: 101, unit_cost: 50000, quantity_received: 10 })
    );
    expect(stocksRepository.increment).toHaveBeenCalledWith({}, 5, 101, 10);
    expect(inboundsRepository.markCompleted).toHaveBeenCalledWith({}, 500, 7);
    expect(result.data).toMatchObject({ items_created: 2, warehouses_stocked: 1, inbound_ids: [500] });
  });

  it('groups rows across two different warehouses into two separate inbound documents', async () => {
    warehousesRepository.findByCode.mockImplementation(async (db, code) =>
      code === 'WH-PUSAT' ? { id: 1, code: 'WH-PUSAT', bu_id: BU_ID } : { id: 2, code: 'WH-CABANG', bu_id: BU_ID }
    );
    repository.create.mockResolvedValueOnce({ id: 1 }).mockResolvedValueOnce({ id: 2 });
    inboundsRepository.insertHeader.mockResolvedValueOnce(500).mockResolvedValueOnce(501);
    stockMutationsRepository.create.mockResolvedValue(1);

    const file = csvFile(
      'sku,name,unit,warehouse_code,quantity,unit_cost\n' +
        'SKU-1,Router,pcs,WH-PUSAT,10,50000\n' +
        'SKU-2,Switch,pcs,WH-CABANG,5,30000\n'
    );

    const result = await importItems(fakePool, file, { userId: 1, buId: BU_ID });

    expect(inboundsRepository.insertHeader).toHaveBeenCalledTimes(2);
    expect(result.data.warehouses_stocked).toBe(2);
    expect(result.data.inbound_ids).toEqual([500, 501]);
  });
  describe('number formats', () => {
    const header = 'sku,name,unit,min_stock,selling_price,warehouse_code,quantity,unit_cost';
    const row = ({ min = '', price = '', qty = '10', cost = '1800' } = {}) =>
      csvFile(`${header}\nSKU-1,Router,pcs,${min},${price},WH-X,${qty},${cost}\n`);
    const hint = (value) => ` (got "${value}" — write plain digits such as 1800, without thousands separators or "Rp")`;

    beforeEach(() => {
      warehousesRepository.findByCode.mockResolvedValue({ id: 5, code: 'WH-X', bu_id: BU_ID });
    });

    it.each([
      ['unit_cost', { cost: '1.800' }, `unit_cost is required and must be a non-negative number when quantity > 0${hint('1.800')}`],
      ['selling_price', { price: '14.500' }, `selling_price must be a non-negative number${hint('14.500')}`],
      ['quantity', { qty: '1.000' }, `quantity must be a non-negative whole number${hint('1.000')}`],
      ['min_stock', { min: '1.000' }, `min_stock must be a non-negative whole number${hint('1.000')}`],
      ['a "Rp" prefix', { price: 'Rp 1800' }, `selling_price must be a non-negative number${hint('Rp 1800')}`],
      ['a decimal quantity', { qty: '1.5' }, `quantity must be a non-negative whole number${hint('1.5')}`]
    ])('rejects %s written ambiguously instead of guessing', async (_label, values, message) => {
      await expect(importItems(fakePool, row(values), { userId: 1, buId: BU_ID })).rejects.toMatchObject({
        code: 'IMPORT_VALIDATION_FAILED',
        details: [{ row: 2, message }]
      });
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('still accepts plain digits and prices with decimals (including the "2500.00" an export writes)', async () => {
      repository.create.mockResolvedValue({ id: 1 });
      inboundsRepository.insertHeader.mockResolvedValue(500);
      stockMutationsRepository.create.mockResolvedValue(900);

      await importItems(fakePool, row({ min: '50', price: '2500.00', qty: '1000', cost: '1800.5' }), { userId: 1, buId: BU_ID });

      expect(repository.create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ min_stock: 50, selling_price: 2500 }),
        1
      );
      expect(inboundsRepository.insertDetails).toHaveBeenCalledWith(expect.anything(), 500, [
        { item_id: 1, quantity: 1000, unit_price: 1800.5 }
      ]);
    });
  });

  describe('multi-satuan columns', () => {
    const HEAD = 'sku,name,unit,boleh_desimal,satuan_2,isi_2,barcode_2,harga_2,satuan_3,isi_3,barcode_3,harga_3,satuan_4,isi_4';

    it('creates the extra units of a new item', async () => {
      repository.create.mockResolvedValue({ id: 5 });
      const file = csvFile(`${HEAD}\nMIE,Mie,PCS,,PAK,6,,,DUS,24,899-DUS,80000,,\n`);

      const result = await importItems(fakePool, file, { userId: 7, buId: BU_ID });

      expect(unitsRepository.create).toHaveBeenCalledWith({}, 5, { name: 'PAK', conversion_factor: 6, barcode: null, selling_price: null }, 7);
      expect(unitsRepository.create).toHaveBeenCalledWith({}, 5, { name: 'DUS', conversion_factor: 24, barcode: '899-DUS', selling_price: 80000 }, 7);
      expect(result.data).toMatchObject({ units_created: 2, units_updated: 0 });
    });

    it('updates a unit matched by name (case-insensitive), adds new ones and keeps unlisted ones', async () => {
      repository.findBySkuInBu.mockResolvedValue({ id: 42, sku: 'MIE', allow_decimal: 0 });
      repository.update.mockResolvedValue({ id: 42 });
      unitsRepository.findActiveByItemIds.mockResolvedValue([
        { id: 1, item_id: 42, name: 'DUS', conversion_factor: 24, barcode: null },
        { id: 2, item_id: 42, name: 'BAL', conversion_factor: 240, barcode: null }
      ]);
      const file = csvFile(`${HEAD}\nMIE,Mie,PCS,,dus,24,,85000,PAK,6,,,,\n`);

      const result = await importItems(fakePool, file, { userId: 7, buId: BU_ID });

      expect(unitsRepository.update).toHaveBeenCalledWith({}, 1, { name: 'dus', conversion_factor: 24, barcode: null, selling_price: 85000 });
      expect(unitsRepository.create).toHaveBeenCalledWith({}, 42, { name: 'PAK', conversion_factor: 6, barcode: null, selling_price: null }, 7);
      expect(unitsRepository.markDeleted).not.toHaveBeenCalled();
      expect(result.data).toMatchObject({ units_created: 1, units_updated: 1 });
    });

    it('rejects going past 3 extra units counting the ones the item already has', async () => {
      repository.findBySkuInBu.mockResolvedValue({ id: 42, sku: 'MIE', allow_decimal: 0 });
      unitsRepository.findActiveByItemIds.mockResolvedValue([
        { id: 1, item_id: 42, name: 'DUS', conversion_factor: 24 },
        { id: 2, item_id: 42, name: 'BAL', conversion_factor: 240 }
      ]);
      const file = csvFile(`${HEAD}\nMIE,Mie,PCS,,PAK,6,,,RENTENG,10,,,,\n`);

      await expect(importItems(fakePool, file, { userId: 7, buId: BU_ID })).rejects.toMatchObject({
        details: [{ row: 2, message: 'an item can have at most 3 extra units (it already has DUS, BAL)' }]
      });
      expect(unitsRepository.create).not.toHaveBeenCalled();
    });

    it('refuses to change the conversion of a unit already used on documents', async () => {
      repository.findBySkuInBu.mockResolvedValue({ id: 42, sku: 'MIE', allow_decimal: 0 });
      unitsRepository.findActiveByItemIds.mockResolvedValue([{ id: 1, item_id: 42, name: 'DUS', conversion_factor: 24 }]);
      unitsRepository.isUsed.mockResolvedValue(true);
      const file = csvFile(`${HEAD}\nMIE,Mie,PCS,,DUS,40,,,,,,,,\n`);

      await expect(importItems(fakePool, file, { userId: 7, buId: BU_ID })).rejects.toMatchObject({
        details: [{ row: 2, message: 'isi_2: unit "DUS" is already used on documents, its conversion (24) can no longer change' }]
      });
    });

    it('checks each unit column', async () => {
      const file = csvFile(
        `${HEAD}\n` +
          'A,Item A,PCS,,,24,,,,,,,,\n' + // isi without satuan
          'B,Item B,PCS,,pcs,1,,,,,,,,\n' + // the base unit again
          'C,Item C,PCS,,DUS,2.5,,,,,,,,\n' + // fraction of a whole-number item
          'D,Item D,PCS,,DUS,,,,,,,,,\n' + // no isi
          'E,Item E,PCS,,DUS,12,,,DUS,24,,,,\n' + // same unit twice
          'F,Item F,PCS,mungkin,,,,,,,,,,\n' + // unreadable flag
          'G,Item G,PCS,,PAK,1,,,,,,,,\n' // a unit must hold more than one base unit
      );

      await expect(importItems(fakePool, file, { userId: 7, buId: BU_ID })).rejects.toMatchObject({
        details: [
          { row: 2, message: 'isi_2/barcode_2/harga_2 given without satuan_2' },
          { row: 3, message: 'satuan_2 "pcs" is already the base unit (unit)' },
          { row: 4, message: 'isi_2 must be a whole number: item "C" only takes whole PCS (got "2.5" — write plain digits such as 1800, without thousands separators or "Rp")' },
          { row: 5, message: 'isi_2 is required for satuan_2 "DUS"' },
          { row: 6, message: 'satuan_3 "DUS" appears twice in this row' },
          { row: 7, message: 'boleh_desimal must be "ya" or "tidak" (got "mungkin")' },
          { row: 8, message: 'isi_2 must be more than 1 (how many PCS one PAK holds), at most 3 decimals (got "1" — write plain digits such as 1800, without thousands separators or "Rp")' }
        ]
      });
    });

    it('rejects a barcode given twice in the file, base or unit', async () => {
      const file = csvFile('sku,barcode,name,unit,satuan_2,isi_2,barcode_2\nA,111,Item A,PCS,DUS,24,222\nB,222,Item B,PCS,,,\n');

      await expect(importItems(fakePool, file, { userId: 7, buId: BU_ID })).rejects.toMatchObject({
        details: [{ row: 3, message: 'barcode "222" is already used in this file (row 2, barcode_2)' }]
      });
    });

    it('rejects a unit barcode that belongs to another item\'s unit, allows the item\'s own', async () => {
      repository.findBySkuInBu.mockResolvedValue({ id: 42, sku: 'MIE', allow_decimal: 0 });
      repository.update.mockResolvedValue({ id: 42 });
      unitsRepository.findActiveByItemIds.mockResolvedValue([{ id: 1, item_id: 42, name: 'DUS', conversion_factor: 24, barcode: '899-DUS' }]);
      unitsRepository.findByBarcodeInBu.mockImplementation(async (db, barcode) =>
        barcode === '899-DUS' ? { id: 1, item_id: 42, name: 'DUS' } : barcode === '777' ? { id: 9, item_id: 77, name: 'DUS' } : null
      );

      const own = csvFile('sku,name,unit,satuan_2,isi_2,barcode_2\nMIE,Mie,PCS,DUS,24,899-DUS\n');
      await expect(importItems(fakePool, own, { userId: 7, buId: BU_ID })).resolves.toBeDefined();

      const other = csvFile('sku,name,unit,satuan_2,isi_2,barcode_2\nMIE,Mie,PCS,PAK,6,777\n');
      await expect(importItems(fakePool, other, { userId: 7, buId: BU_ID })).rejects.toMatchObject({
        details: [{ row: 2, message: 'barcode_2 "777" is already assigned to another item or unit in this business unit' }]
      });
    });

    it('takes decimal quantities only for a boleh_desimal item', async () => {
      warehousesRepository.findByCode.mockResolvedValue({ id: 3, bu_id: BU_ID });
      repository.create.mockResolvedValue({ id: 5 });
      inboundsRepository.insertHeader.mockResolvedValue(70);
      stockMutationsRepository.create.mockResolvedValue(900);

      const whole = csvFile('sku,name,unit,min_stock,warehouse_code,quantity,unit_cost\nG,Gula,kg,0.5,WH,2.5,17000\n');
      await expect(importItems(fakePool, whole, { userId: 7, buId: BU_ID })).rejects.toMatchObject({
        details: [
          { row: 2, message: 'min_stock must be a non-negative whole number (got "0.5" — write plain digits such as 1800, without thousands separators or "Rp")' },
          { row: 2, message: 'quantity must be a non-negative whole number (got "2.5" — write plain digits such as 1800, without thousands separators or "Rp")' }
        ]
      });

      const decimal = csvFile('sku,name,unit,boleh_desimal,min_stock,warehouse_code,quantity,unit_cost\nG,Gula,kg,ya,0.5,WH,2.5,17000\n');
      await importItems(fakePool, decimal, { userId: 7, buId: BU_ID });
      expect(repository.create).toHaveBeenCalledWith({}, expect.objectContaining({ allow_decimal: true, min_stock: 0.5 }), 7);
      expect(stocksRepository.increment).toHaveBeenCalledWith({}, 3, 5, 2.5);
      expect(stockMutationsRepository.create).toHaveBeenCalledWith({}, expect.objectContaining({ quantity: 2.5, total_cost: '42500.00' }));
    });

    it('keeps an existing item\'s boleh_desimal when the column is blank, and refuses to switch it off over fractional stock', async () => {
      repository.findBySkuInBu.mockResolvedValue({ id: 42, sku: 'G', allow_decimal: 1 });
      repository.update.mockResolvedValue({ id: 42 });

      await importItems(fakePool, csvFile('sku,name,unit,min_stock\nG,Gula,kg,1.25\n'), { userId: 7, buId: BU_ID });
      expect(repository.update).toHaveBeenCalledWith({}, 42, expect.objectContaining({ allow_decimal: true, min_stock: 1.25 }));

      repository.hasFractionalStock.mockResolvedValue(true);
      await expect(
        importItems(fakePool, csvFile('sku,name,unit,boleh_desimal\nG,Gula,kg,tidak\n'), { userId: 7, buId: BU_ID })
      ).rejects.toMatchObject({
        details: [{ row: 2, message: 'boleh_desimal cannot be switched off: item "G" still has a fractional quantity in stock' }]
      });
    });
  });
});
