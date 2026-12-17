import { directBuIdsCondition } from '../../shared/auth/bu-filter.js';

const COLUMNS = 'id, item_id, name, conversion_factor, barcode, selling_price, created_by, created_at, updated_at';

export async function findActiveByItemIds(db, itemIds) {
  if (!itemIds.length) return [];
  const placeholders = itemIds.map(() => '?').join(', ');
  const [rows] = await db.execute(
    `SELECT ${COLUMNS} FROM item_units WHERE item_id IN (${placeholders}) AND deleted_at IS NULL ORDER BY item_id, conversion_factor`,
    itemIds
  );
  return rows;
}

export async function findById(db, id) {
  const [rows] = await db.execute(`SELECT ${COLUMNS}, deleted_at FROM item_units WHERE id = ?`, [id]);
  return rows[0] ?? null;
}

// Units (active or not) by id, for resolving document lines. A deleted unit is returned too so the
// caller can say so instead of "not found".
export async function findByIds(db, ids) {
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(', ');
  const [rows] = await db.execute(`SELECT ${COLUMNS}, deleted_at FROM item_units WHERE id IN (${placeholders})`, ids);
  return rows;
}

export async function countActiveForItem(db, itemId) {
  const [rows] = await db.execute('SELECT COUNT(*) AS total FROM item_units WHERE item_id = ? AND deleted_at IS NULL', [itemId]);
  return Number(rows[0].total);
}

export async function findActiveByName(db, itemId, name) {
  const [rows] = await db.execute(
    `SELECT ${COLUMNS} FROM item_units WHERE item_id = ? AND name = ? AND deleted_at IS NULL`,
    [itemId, name]
  );
  return rows[0] ?? null;
}

// Barcode uniqueness spans items.barcode and item_units.barcode within one business unit.
export async function findByBarcodeInBu(db, barcode, buId) {
  const [rows] = await db.execute(
    `SELECT u.${COLUMNS.split(', ').join(', u.')}
     FROM item_units u JOIN items i ON i.id = u.item_id
     WHERE u.barcode = ? AND u.deleted_at IS NULL AND i.deleted_at IS NULL AND i.bu_id <=> ?`,
    [barcode, buId]
  );
  return rows[0] ?? null;
}

export async function findByBarcodeInBuIds(db, barcode, buIds) {
  const bu = directBuIdsCondition('i.bu_id', buIds);
  const [rows] = await db.execute(
    `SELECT u.${COLUMNS.split(', ').join(', u.')}
     FROM item_units u JOIN items i ON i.id = u.item_id
     WHERE u.barcode = ? AND u.deleted_at IS NULL AND i.deleted_at IS NULL${bu ? ` AND ${bu.clause}` : ''}`,
    [barcode, ...(bu ? bu.params : [])]
  );
  return rows[0] ?? null;
}

// True once any document line points at the unit: from then on its conversion factor is frozen.
export async function isUsed(db, unitId) {
  const [rows] = await db.execute(
    `SELECT EXISTS (SELECT 1 FROM invoice_details WHERE unit_id = ?)
         OR EXISTS (SELECT 1 FROM inventory_transaction_details WHERE unit_id = ?)
         OR EXISTS (SELECT 1 FROM stock_transfer_details WHERE unit_id = ?)
         OR EXISTS (SELECT 1 FROM item_return_details WHERE unit_id = ?) AS used`,
    [unitId, unitId, unitId, unitId]
  );
  return Boolean(Number(rows[0].used));
}

export async function create(db, itemId, { name, conversion_factor, barcode = null, selling_price = null }, createdBy = null) {
  const [result] = await db.execute(
    'INSERT INTO item_units (item_id, name, conversion_factor, barcode, selling_price, created_by) VALUES (?, ?, ?, ?, ?, ?)',
    [itemId, name, conversion_factor, barcode, selling_price, createdBy]
  );
  return findById(db, result.insertId);
}

export async function update(db, id, { name, conversion_factor, barcode = null, selling_price = null }) {
  await db.execute(
    `UPDATE item_units SET name = ?, conversion_factor = ?, barcode = ?, selling_price = ?, updated_at = CURRENT_TIMESTAMP(3)
     WHERE id = ?`,
    [name, conversion_factor, barcode, selling_price, id]
  );
  return findById(db, id);
}

export async function markDeleted(db, id) {
  await db.execute(
    'UPDATE item_units SET deleted_at = CURRENT_TIMESTAMP(3), updated_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND deleted_at IS NULL',
    [id]
  );
}

// allow_decimal and base unit name of the items on a document, for resolving its lines.
export async function findItemUnitInfo(db, itemIds) {
  if (!itemIds.length) return [];
  const placeholders = itemIds.map(() => '?').join(', ');
  const [rows] = await db.execute(`SELECT id, unit, allow_decimal FROM items WHERE id IN (${placeholders})`, itemIds);
  return rows;
}
