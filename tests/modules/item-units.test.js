import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as unitsRepository from '../../src/modules/items/item-units.repository.js';
import * as itemsRepository from '../../src/modules/items/items.repository.js';
import {
  resolveLineUnits,
  groupLinesByItem,
  splitCostOverLines,
  assertWholeBaseQuantities
} from '../../src/modules/items/item-units.resolver.js';
import * as service from '../../src/modules/items/items.service.js';

vi.mock('../../src/modules/items/item-units.repository.js');
vi.mock('../../src/modules/items/items.repository.js');
vi.mock('../../src/modules/inventory/stocks/stocks.repository.js');

const db = {};
const DUS = { id: 9, item_id: 1, name: 'DUS', conversion_factor: '24.0000', deleted_at: null };

describe('resolveLineUnits', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    unitsRepository.findItemUnitInfo.mockResolvedValue([{ id: 1, unit: 'PCS', allow_decimal: 0 }]);
    unitsRepository.findByIds.mockResolvedValue([DUS]);
  });

  it('leaves whole base-unit lines alone without touching the database', async () => {
    const lines = await resolveLineUnits(db, [{ item_id: 1, quantity: 5, unit_price: 1000 }]);
    expect(lines).toEqual([
      { item_id: 1, quantity: 5, unit_price: 1000, unit_id: null, unit_name: null, conversion_factor: 1, unit_quantity: 5 }
    ]);
    expect(unitsRepository.findItemUnitInfo).not.toHaveBeenCalled();
  });

  it('converts a unit line to base quantity and keeps the entered quantity as unit_quantity', async () => {
    const [line] = await resolveLineUnits(db, [{ item_id: 1, unit_id: 9, quantity: 2, unit_price: 95000 }]);
    expect(line).toMatchObject({ unit_id: 9, unit_name: 'DUS', conversion_factor: 24, unit_quantity: 2, quantity: 48, unit_price: 95000 });
  });

  it('accepts half a DUS when it is a whole number of PCS, rejects it otherwise', async () => {
    const [half] = await resolveLineUnits(db, [{ item_id: 1, unit_id: 9, quantity: 0.5 }]);
    expect(half.quantity).toBe(12);

    await expect(resolveLineUnits(db, [{ item_id: 1, unit_id: 9, quantity: 0.3 }])).rejects.toMatchObject({
      statusCode: 400,
      code: 'QUANTITY_NOT_WHOLE'
    });
  });

  it('allows fractional base quantities for an allow_decimal item', async () => {
    unitsRepository.findItemUnitInfo.mockResolvedValue([{ id: 1, unit: 'KG', allow_decimal: 1 }]);
    const [line] = await resolveLineUnits(db, [{ item_id: 1, quantity: 0.25 }]);
    expect(line).toMatchObject({ quantity: 0.25, unit_name: 'KG' });
  });

  it('rejects a unit of another item, a deleted unit and a repeated item+unit', async () => {
    await expect(resolveLineUnits(db, [{ item_id: 2, unit_id: 9, quantity: 1 }])).rejects.toMatchObject({ code: 'UNIT_NOT_FOUND' });

    unitsRepository.findByIds.mockResolvedValue([{ ...DUS, deleted_at: '2026-12-01' }]);
    await expect(resolveLineUnits(db, [{ item_id: 1, unit_id: 9, quantity: 1 }])).rejects.toMatchObject({ code: 'UNIT_DELETED' });

    unitsRepository.findByIds.mockResolvedValue([DUS]);
    await expect(
      resolveLineUnits(db, [
        { item_id: 1, unit_id: 9, quantity: 1 },
        { item_id: 1, unit_id: 9, quantity: 2 }
      ])
    ).rejects.toMatchObject({ code: 'DUPLICATE_LINE' });
  });

  it('lets one item appear once per unit', async () => {
    const lines = await resolveLineUnits(db, [
      { item_id: 1, unit_id: 9, quantity: 1 },
      { item_id: 1, quantity: 3 }
    ]);
    expect(lines.map((line) => line.quantity)).toEqual([24, 3]);
  });
});

describe('assertWholeBaseQuantities', () => {
  beforeEach(() => vi.resetAllMocks());

  it('skips the lookup for whole numbers and rejects fractions of a whole-only item', async () => {
    await assertWholeBaseQuantities(db, [{ item_id: 1, quantity: 3 }]);
    expect(unitsRepository.findItemUnitInfo).not.toHaveBeenCalled();

    unitsRepository.findItemUnitInfo.mockResolvedValue([{ id: 1, unit: 'PCS', allow_decimal: 0 }]);
    await expect(assertWholeBaseQuantities(db, [{ item_id: 1, quantity: 1.5 }])).rejects.toMatchObject({
      code: 'QUANTITY_NOT_WHOLE'
    });
  });
});

describe('groupLinesByItem / splitCostOverLines', () => {
  it('adds up lines of one item and keeps first-seen order', () => {
    const groups = groupLinesByItem([
      { id: 1, item_id: 5, quantity: 24 },
      { id: 2, item_id: 6, quantity: 1 },
      { id: 3, item_id: 5, quantity: 3 }
    ]);
    expect(groups.map((g) => [g.item_id, g.quantity, g.lines.map((l) => l.id)])).toEqual([
      [5, 27, [1, 3]],
      [6, 1, [2]]
    ]);
  });

  it('splits cost by base quantity and gives the rounding remainder to the last line', () => {
    const parts = splitCostOverLines('100.00', [{ quantity: 1 }, { quantity: 1 }, { quantity: 1 }], 3);
    expect(parts.map((p) => p.costAmount)).toEqual([33.33, 33.33, 33.34]);
  });
});

describe('items.service units', () => {
  const item = { id: 1, sku: 'GULA', unit: 'PCS', allow_decimal: 0, bu_id: 3, deleted_at: null };

  beforeEach(() => {
    vi.resetAllMocks();
    itemsRepository.findById.mockResolvedValue(item);
    unitsRepository.countActiveForItem.mockResolvedValue(0);
    unitsRepository.findActiveByName.mockResolvedValue(null);
    unitsRepository.findByBarcodeInBu.mockResolvedValue(null);
    itemsRepository.findByBarcodeInBu.mockResolvedValue(null);
    unitsRepository.create.mockImplementation(async (d, itemId, payload) => ({ id: 9, item_id: itemId, ...payload }));
  });

  it('creates a unit', async () => {
    const result = await service.createItemUnit(db, 1, { name: 'DUS', conversion_factor: 24, barcode: '899' }, [3], 7);
    expect(result.data).toMatchObject({ id: 9, name: 'DUS', conversion_factor: 24 });
    expect(unitsRepository.create).toHaveBeenCalledWith(db, 1, { name: 'DUS', conversion_factor: 24, barcode: '899' }, 7);
  });

  it('refuses the base unit name, a fourth unit, a fractional factor and a taken barcode', async () => {
    await expect(service.createItemUnit(db, 1, { name: 'pcs', conversion_factor: 2 }, [3])).rejects.toMatchObject({
      code: 'UNIT_NAME_IS_BASE'
    });

    unitsRepository.countActiveForItem.mockResolvedValue(3);
    await expect(service.createItemUnit(db, 1, { name: 'BAL', conversion_factor: 240 }, [3])).rejects.toMatchObject({
      code: 'TOO_MANY_UNITS'
    });
    unitsRepository.countActiveForItem.mockResolvedValue(0);

    await expect(service.createItemUnit(db, 1, { name: 'DUS', conversion_factor: 2.5 }, [3])).rejects.toMatchObject({
      code: 'FACTOR_NOT_WHOLE'
    });

    itemsRepository.findByBarcodeInBu.mockResolvedValue({ id: 2 });
    await expect(
      service.createItemUnit(db, 1, { name: 'DUS', conversion_factor: 24, barcode: '899' }, [3])
    ).rejects.toMatchObject({ code: 'ITEM_BARCODE_EXISTS' });
  });

  it('freezes the conversion factor once a document used the unit', async () => {
    unitsRepository.findById.mockResolvedValue({ ...DUS, barcode: null });
    unitsRepository.isUsed.mockResolvedValue(true);

    await expect(service.updateItemUnit(db, 1, 9, { name: 'DUS', conversion_factor: 20 }, [3])).rejects.toMatchObject({
      statusCode: 409,
      code: 'UNIT_IN_USE'
    });

    unitsRepository.update.mockResolvedValue({ ...DUS, selling_price: '90000.00' });
    await expect(
      service.updateItemUnit(db, 1, 9, { name: 'DUS', conversion_factor: 24, selling_price: 90000 }, [3])
    ).resolves.toMatchObject({ data: { selling_price: '90000.00' } });
  });

  it('resolves a scanned DUS barcode to its item with scanned_unit set', async () => {
    itemsRepository.findByBarcodeInBuIds.mockResolvedValue(null);
    unitsRepository.findByBarcodeInBuIds.mockResolvedValue(DUS);
    unitsRepository.findActiveByItemIds.mockResolvedValue([DUS]);

    const result = await service.getItemByBarcode(db, '899', null, [3]);
    expect(result.data).toMatchObject({ id: 1, scanned_unit: { id: 9, name: 'DUS' }, units: [{ id: 9 }], allow_decimal: false });
  });
});

describe('quantityBreakdown', () => {
  const units = [
    { name: 'PAK', conversion_factor: '6.0000' },
    { name: 'DUS', conversion_factor: '24.0000' }
  ];

  it('splits from the largest unit down and keeps the rest in the base unit', async () => {
    const { quantityBreakdown } = await import('../../src/modules/items/item-units.resolver.js');
    expect(quantityBreakdown(130, 'PCS', units)).toBe('5 DUS 1 PAK 4 PCS');
    expect(quantityBreakdown(48, 'PCS', units)).toBe('2 DUS');
    expect(quantityBreakdown(5, 'PCS', units)).toBe('5 PCS');
    expect(quantityBreakdown(0, 'PCS', units)).toBeNull();
    expect(quantityBreakdown(130, 'PCS', [])).toBeNull();
  });
});
