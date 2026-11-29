const PLAN_COLUMNS = [
  'id',
  'code',
  'name',
  'description',
  'price_monthly',
  'price_yearly',
  'max_business_units',
  'max_warehouses',
  'max_users',
  'max_items',
  'features',
  'is_active',
  'sort_order',
  'created_at',
  'updated_at'
];

const SUBSCRIPTION_COLUMNS =
  'id, company_id, company_name, plan_id, status, billing_cycle, current_period_start, current_period_end, notes, updated_by, created_at, updated_at';

const INVOICE_COLUMNS =
  'i.id, i.invoice_number, i.company_id, i.plan_id, p.code AS plan_code, p.name AS plan_name, i.billing_cycle, i.amount, i.status, ' +
  'i.due_date, i.payment_reference, i.paid_at, i.period_start, i.period_end, i.notes, i.created_by, i.confirmed_by, i.created_at, i.updated_at';

// ---------------------------------------------------------------- plans

export async function listPlans(db, { includeInactive = false } = {}) {
  const [rows] = await db.execute(
    `SELECT ${PLAN_COLUMNS.join(', ')} FROM subscription_plans
     ${includeInactive ? '' : 'WHERE is_active = 1'}
     ORDER BY sort_order ASC, id ASC`
  );
  return rows;
}

export async function findPlanById(db, id) {
  const [rows] = await db.execute(`SELECT ${PLAN_COLUMNS.join(', ')} FROM subscription_plans WHERE id = ?`, [id]);
  return rows[0] ?? null;
}

export async function findPlanByCode(db, code) {
  const [rows] = await db.execute(`SELECT ${PLAN_COLUMNS.join(', ')} FROM subscription_plans WHERE code = ?`, [code]);
  return rows[0] ?? null;
}

const PLAN_WRITABLE = [
  'code',
  'name',
  'description',
  'price_monthly',
  'price_yearly',
  'max_business_units',
  'max_warehouses',
  'max_users',
  'max_items',
  'features',
  'is_active',
  'sort_order'
];

function planValue(key, value) {
  if (key === 'features') return JSON.stringify(value ?? []);
  if (key === 'is_active') return value ? 1 : 0;
  return value ?? null;
}

export async function createPlan(db, payload) {
  const keys = PLAN_WRITABLE.filter((key) => payload[key] !== undefined);
  const [result] = await db.execute(
    `INSERT INTO subscription_plans (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
    keys.map((key) => planValue(key, payload[key]))
  );
  return findPlanById(db, result.insertId);
}

// Partial update: only the keys present in `payload` are written.
export async function updatePlan(db, id, payload) {
  const keys = PLAN_WRITABLE.filter((key) => payload[key] !== undefined);
  if (keys.length > 0) {
    await db.execute(
      `UPDATE subscription_plans SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE id = ?`,
      [...keys.map((key) => planValue(key, payload[key])), id]
    );
  }
  return findPlanById(db, id);
}

// ---------------------------------------------------------------- subscriptions

export async function findSubscription(db, companyId) {
  const [rows] = await db.execute(`SELECT ${SUBSCRIPTION_COLUMNS} FROM company_subscriptions WHERE company_id = ?`, [
    companyId
  ]);
  return rows[0] ?? null;
}

// INSERT IGNORE: two first requests of a new company racing to start its trial both end up reading
// the same single row (company_id is UNIQUE) instead of one of them failing.
export async function insertSubscriptionIfMissing(db, row) {
  await db.execute(
    `INSERT IGNORE INTO company_subscriptions
       (company_id, company_name, plan_id, status, billing_cycle, current_period_start, current_period_end, notes, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.company_id,
      row.company_name ?? null,
      row.plan_id,
      row.status,
      row.billing_cycle,
      row.current_period_start,
      row.current_period_end,
      row.notes ?? null,
      row.updated_by ?? null
    ]
  );
  return findSubscription(db, row.company_id);
}

const SUBSCRIPTION_WRITABLE = [
  'company_name',
  'plan_id',
  'status',
  'billing_cycle',
  'current_period_start',
  'current_period_end',
  'notes',
  'updated_by'
];

export async function updateSubscription(db, companyId, payload) {
  const keys = SUBSCRIPTION_WRITABLE.filter((key) => payload[key] !== undefined);
  if (keys.length > 0) {
    await db.execute(
      `UPDATE company_subscriptions SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE company_id = ?`,
      [...keys.map((key) => payload[key] ?? null), companyId]
    );
  }
  return findSubscription(db, companyId);
}

function subscriptionFilter({ status = null, planId = null } = {}) {
  const conditions = [];
  const params = [];
  if (status) {
    conditions.push('status = ?');
    params.push(status);
  }
  if (planId) {
    conditions.push('plan_id = ?');
    params.push(planId);
  }
  return { clause: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

export async function listSubscriptions(db, { status, planId, limit, offset }) {
  const { clause, params } = subscriptionFilter({ status, planId });
  const [rows] = await db.execute(
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM company_subscriptions ${clause} ORDER BY current_period_end ASC, id ASC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return rows;
}

export async function countSubscriptions(db, { status, planId }) {
  const { clause, params } = subscriptionFilter({ status, planId });
  const [rows] = await db.execute(`SELECT COUNT(*) AS total FROM company_subscriptions ${clause}`, params);
  return Number(rows[0].total);
}

// ---------------------------------------------------------------- usage

// What a company currently uses, counted over every BU mapped to it in business_unit_companies.
// users = accounts whose home BU is in the company and that have used the app at least once
// (user_directory is filled from verified tokens — users themselves live in auth-backend).
export async function countUsage(db, companyId) {
  const companyBus = 'SELECT bu_id FROM business_unit_companies WHERE company_id = ?';
  const [[businessUnits], [warehouses], [items], [users]] = await Promise.all([
    db.execute('SELECT COUNT(*) AS total FROM business_unit_companies WHERE company_id = ?', [companyId]),
    db.execute(`SELECT COUNT(*) AS total FROM warehouses WHERE bu_id IN (${companyBus})`, [companyId]),
    db.execute(`SELECT COUNT(*) AS total FROM items WHERE deleted_at IS NULL AND bu_id IN (${companyBus})`, [companyId]),
    db.execute(
      `SELECT COUNT(*) AS total FROM user_directory
       WHERE bu_id IN (${companyBus}) AND role NOT IN ('super-admin', 'integration-readonly', 'integration-requester')`,
      [companyId]
    )
  ]);
  return {
    business_units: Number(businessUnits[0].total),
    warehouses: Number(warehouses[0].total),
    items: Number(items[0].total),
    users: Number(users[0].total)
  };
}

// ---------------------------------------------------------------- invoices

export async function findInvoiceById(db, id) {
  const [rows] = await db.execute(
    `SELECT ${INVOICE_COLUMNS} FROM subscription_invoices i JOIN subscription_plans p ON p.id = i.plan_id WHERE i.id = ?`,
    [id]
  );
  return rows[0] ?? null;
}

export async function createInvoice(db, row) {
  const [result] = await db.execute(
    `INSERT INTO subscription_invoices (company_id, plan_id, billing_cycle, amount, due_date, notes, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [row.company_id, row.plan_id, row.billing_cycle, row.amount, row.due_date ?? null, row.notes ?? null, row.created_by ?? null]
  );
  // Number derived from the id, so it is unique without a counter table: SUB-202611-000042.
  const yearMonth = new Date().toISOString().slice(0, 7).replace('-', '');
  await db.execute('UPDATE subscription_invoices SET invoice_number = ? WHERE id = ?', [
    `SUB-${yearMonth}-${String(result.insertId).padStart(6, '0')}`,
    result.insertId
  ]);
  return findInvoiceById(db, result.insertId);
}

function invoiceFilter({ companyId = null, status = null } = {}) {
  const conditions = [];
  const params = [];
  if (companyId != null) {
    conditions.push('i.company_id = ?');
    params.push(companyId);
  }
  if (status) {
    conditions.push('i.status = ?');
    params.push(status);
  }
  return { clause: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

export async function listInvoices(db, { companyId, status, limit, offset }) {
  const { clause, params } = invoiceFilter({ companyId, status });
  const [rows] = await db.execute(
    `SELECT ${INVOICE_COLUMNS} FROM subscription_invoices i JOIN subscription_plans p ON p.id = i.plan_id
     ${clause} ORDER BY i.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return rows;
}

export async function countInvoices(db, { companyId, status }) {
  const { clause, params } = invoiceFilter({ companyId, status });
  const [rows] = await db.execute(`SELECT COUNT(*) AS total FROM subscription_invoices i ${clause}`, params);
  return Number(rows[0].total);
}

// Guarded on status = 'PENDING' so a double-click / retry can only confirm (or cancel) once:
// returns false when the row was no longer PENDING.
export async function markInvoicePaid(db, id, { paid_at, payment_reference, confirmed_by, period_start, period_end }) {
  const [result] = await db.execute(
    `UPDATE subscription_invoices
     SET status = 'PAID', paid_at = ?, payment_reference = ?, confirmed_by = ?, period_start = ?, period_end = ?
     WHERE id = ? AND status = 'PENDING'`,
    [paid_at, payment_reference ?? null, confirmed_by ?? null, period_start, period_end, id]
  );
  return result.affectedRows === 1;
}

export async function markInvoiceCancelled(db, id, notes = null) {
  const [result] = await db.execute(
    `UPDATE subscription_invoices SET status = 'CANCELLED', notes = COALESCE(?, notes) WHERE id = ? AND status = 'PENDING'`,
    [notes, id]
  );
  return result.affectedRows === 1;
}
