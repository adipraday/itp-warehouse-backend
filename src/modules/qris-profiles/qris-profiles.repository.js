const COLUMNS = `q.id, q.bu_id, q.warehouse_id, w.name AS warehouse_name, q.qr_string, q.merchant_name, q.merchant_city,
  q.nmid, q.active, q.created_by, q.updated_by, q.created_at, q.updated_at`;
const FROM = 'FROM qris_profiles q LEFT JOIN warehouses w ON w.id = q.warehouse_id';

function normalize(row) {
  return row ? { ...row, active: Boolean(row.active) } : null;
}

// buIds null = every BU (super-admin). assignedWarehouseIds (staff roles) narrows warehouse
// profiles to the caller's own warehouses; BU defaults of their BU stay visible.
export async function findAll(db, { buIds = null, assignedWarehouseIds = null, buId = null } = {}) {
  const conditions = [];
  const params = [];
  if (buIds != null) {
    if (buIds.length === 0) return [];
    conditions.push(`q.bu_id IN (${buIds.map(() => '?').join(', ')})`);
    params.push(...buIds);
  }
  if (buId != null) {
    conditions.push('q.bu_id = ?');
    params.push(buId);
  }
  if (assignedWarehouseIds != null) {
    if (assignedWarehouseIds.length === 0) {
      conditions.push('q.warehouse_id IS NULL');
    } else {
      conditions.push(`(q.warehouse_id IS NULL OR q.warehouse_id IN (${assignedWarehouseIds.map(() => '?').join(', ')}))`);
      params.push(...assignedWarehouseIds);
    }
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const [rows] = await db.execute(`SELECT ${COLUMNS} ${FROM} ${where} ORDER BY q.bu_id, q.warehouse_id IS NOT NULL, w.name`, params);
  return rows.map(normalize);
}

export async function findById(db, id) {
  const [rows] = await db.execute(`SELECT ${COLUMNS} ${FROM} WHERE q.id = ?`, [id]);
  return normalize(rows[0]);
}

export async function findByScope(db, buId, warehouseId) {
  const [rows] = await db.execute(
    `SELECT ${COLUMNS} ${FROM} WHERE q.bu_id = ? AND ${warehouseId == null ? 'q.warehouse_id IS NULL' : 'q.warehouse_id = ?'}`,
    warehouseId == null ? [buId] : [buId, warehouseId]
  );
  return normalize(rows[0]);
}

// The register's QR: the warehouse's own active profile, else the BU's active default.
export async function findActiveForWarehouse(db, buId, warehouseId) {
  const [rows] = await db.execute(
    `SELECT ${COLUMNS} ${FROM}
     WHERE q.bu_id = ? AND q.active = 1 AND (q.warehouse_id = ? OR q.warehouse_id IS NULL)
     ORDER BY q.warehouse_id IS NULL LIMIT 1`,
    [buId, warehouseId]
  );
  return normalize(rows[0]);
}

export async function upsert(db, { buId, warehouseId, qrString, merchantName, merchantCity, nmid, active }, userId = null) {
  await db.execute(
    `INSERT INTO qris_profiles (bu_id, warehouse_id, qr_string, merchant_name, merchant_city, nmid, active, created_by, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE qr_string = VALUES(qr_string), merchant_name = VALUES(merchant_name),
       merchant_city = VALUES(merchant_city), nmid = VALUES(nmid), active = VALUES(active), updated_by = VALUES(updated_by)`,
    [buId, warehouseId, qrString, merchantName, merchantCity, nmid, active ? 1 : 0, userId, userId]
  );
  return findByScope(db, buId, warehouseId);
}

export async function remove(db, id) {
  await db.execute('DELETE FROM qris_profiles WHERE id = ?', [id]);
}
