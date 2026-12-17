import { BadRequestError } from '../../shared/errors/app-error.js';
import { roundQty, addQty } from '../../shared/quantity.js';
import * as unitsRepository from './item-units.repository.js';

// Document lines arrive as { item_id, unit_id?, quantity, ... }. With a unit_id, `quantity` is counted
// in that unit (2 DUS); without one it is the base unit, exactly as before units existed. This turns
// each line into what the document tables store: the unit snapshot (unit_id, unit_name,
// conversion_factor), unit_quantity (as entered) and quantity (base units, what stock moves by).
export async function resolveLineUnits(db, lines) {
  const itemIds = [...new Set(lines.map((line) => Number(line.item_id)))];
  const unitIds = [...new Set(lines.filter((line) => line.unit_id != null).map((line) => Number(line.unit_id)))];
  // Base-unit lines with whole quantities (every document before units existed) need nothing from the
  // database: the base unit name is filled in by the INSERT itself.
  const needsLookup = unitIds.length > 0 || lines.some((line) => !Number.isInteger(roundQty(line.quantity)));
  const [items, units] = needsLookup
    ? await Promise.all([unitsRepository.findItemUnitInfo(db, itemIds), unitsRepository.findByIds(db, unitIds)])
    : [[], []];
  const itemById = new Map(items.map((item) => [Number(item.id), item]));
  const unitById = new Map(units.map((unit) => [Number(unit.id), unit]));

  const seen = new Set();
  return lines.map((line) => {
    const itemId = Number(line.item_id);
    const key = `${itemId}:${line.unit_id ?? 0}`;
    if (seen.has(key)) {
      throw new BadRequestError('DUPLICATE_LINE', `Item ${itemId} appears more than once with the same unit`);
    }
    seen.add(key);

    const item = itemById.get(itemId);
    let unit = null;
    if (line.unit_id != null) {
      unit = unitById.get(Number(line.unit_id));
      if (!unit || Number(unit.item_id) !== itemId) {
        throw new BadRequestError('UNIT_NOT_FOUND', `Unit ${line.unit_id} is not a unit of item ${itemId}`);
      }
      if (unit.deleted_at) {
        throw new BadRequestError('UNIT_DELETED', `Unit "${unit.name}" of item ${itemId} has been deleted`);
      }
    }

    const factor = unit ? Number(unit.conversion_factor) : 1;
    const unitQuantity = roundQty(line.quantity);
    const quantity = roundQty(unitQuantity * factor);
    assertWholeIfRequired(item, itemId, quantity);

    return {
      ...line,
      item_id: itemId,
      unit_id: unit ? Number(unit.id) : null,
      unit_name: unit ? unit.name : (item?.unit ?? null),
      conversion_factor: factor,
      unit_quantity: unitQuantity,
      quantity
    };
  });
}

function assertWholeIfRequired(item, itemId, quantity) {
  // An item this lookup did not return was already rejected by assertItemsInScope; treat it as the
  // default (whole quantities only).
  const allowDecimal = Boolean(Number(item?.allow_decimal ?? 0));
  if (!allowDecimal && !Number.isInteger(quantity)) {
    throw new BadRequestError(
      'QUANTITY_NOT_WHOLE',
      `Item ${itemId}: ${quantity} is not a whole number of its base unit${item?.unit ? ` (${item.unit})` : ''}`
    );
  }
}

// For inputs that are already in base units (e.g. how much of a purchase arrived).
export async function assertWholeBaseQuantities(db, lines) {
  if (lines.every((line) => Number.isInteger(roundQty(line.quantity)))) return;
  const itemIds = [...new Set(lines.map((line) => Number(line.item_id)))];
  const items = await unitsRepository.findItemUnitInfo(db, itemIds);
  const itemById = new Map(items.map((item) => [Number(item.id), item]));
  for (const line of lines) {
    assertWholeIfRequired(itemById.get(Number(line.item_id)), Number(line.item_id), roundQty(line.quantity));
  }
}

// Stock moves once per item per document (stock_mutations is unique on that), so lines of the same item
// in different units are added up first. Keeps first-seen item order.
export function groupLinesByItem(lines) {
  const groups = new Map();
  for (const line of lines) {
    const itemId = Number(line.item_id);
    const group = groups.get(itemId) ?? { item_id: itemId, quantity: 0, lines: [] };
    group.quantity = addQty(group.quantity, line.quantity);
    group.lines.push(line);
    groups.set(itemId, group);
  }
  return [...groups.values()];
}

// Splits an item's FIFO cost over its lines in proportion to their base quantity; the last line takes
// the rounding remainder so the parts always add up to the total.
export function splitCostOverLines(totalCost, lines, groupQuantity) {
  const total = Number(totalCost);
  let assigned = 0;
  return lines.map((line, index) => {
    const amount =
      index === lines.length - 1
        ? Number((total - assigned).toFixed(2))
        : Number(((total * Number(line.quantity)) / Number(groupQuantity)).toFixed(2));
    assigned = Number((assigned + amount).toFixed(2));
    return { line, costAmount: amount };
  });
}

// "5 DUS 10 PCS" for 130 PCS with a DUS of 24: whole units from the largest down, the rest in the base
// unit. null when the item has no extra units (the plain quantity says it all), or for 0 / negative.
export function quantityBreakdown(quantity, baseUnit, units) {
  const total = roundQty(quantity);
  if (!units?.length || !(total > 0)) return null;
  const parts = [];
  let rest = total;
  for (const unit of [...units].sort((a, b) => Number(b.conversion_factor) - Number(a.conversion_factor))) {
    const factor = Number(unit.conversion_factor);
    const count = Math.floor(roundQty(rest / factor) + 1e-9);
    if (count > 0) {
      parts.push(`${count} ${unit.name}`);
      rest = roundQty(rest - count * factor);
    }
  }
  if (rest > 0 || parts.length === 0) parts.push(`${rest} ${baseUnit}`);
  return parts.join(' ');
}

// Adds quantity_breakdown to stock rows ({ item_id, unit, quantity }).
export async function withQuantityBreakdown(db, rows) {
  if (!rows.length) return rows;
  const itemIds = [...new Set(rows.map((row) => Number(row.item_id)))];
  const units = await unitsRepository.findActiveByItemIds(db, itemIds);
  return rows.map((row) => ({
    ...row,
    quantity_breakdown: quantityBreakdown(
      row.quantity,
      row.unit,
      units.filter((unit) => Number(unit.item_id) === Number(row.item_id))
    )
  }));
}
