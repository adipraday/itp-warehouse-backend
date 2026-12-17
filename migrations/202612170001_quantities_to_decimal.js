// Multi-satuan Fase A (docs/desain-multi-satuan.md): every quantity column INT -> DECIMAL(15,3), and
// FIFO unit costs DECIMAL(15,2) -> DECIMAL(19,6). No behaviour changes yet: every existing INT fits
// exactly, validation still only accepts whole numbers, and the API keeps returning quantities as
// numbers (src/config/database.js casts scale-3 DECIMALs back to Number). Scale 3 is reserved for
// quantities so that cast can recognise them; do not use DECIMAL(x,3) for anything else.
//
// Why the extra steps around a plain MODIFY:
// - Generated columns computed from a quantity (amount, total_price, total_cost, difference) are
//   dropped first and re-added afterwards with the same expression, so neither engine has to decide
//   whether a base column used by a stored generated column may change type.
// - The initial schema declared most CHECKs inline on the column. MariaDB (production) keeps those
//   as column-level constraints and a MODIFY that does not repeat them silently drops them; MySQL
//   stores them as table constraints and keeps them. So after the MODIFYs each required check is
//   looked up and re-added (as a named table constraint) only if no remaining check covers the column.
//
// This ALTERs (and copies) the stock, mutation and FIFO tables: run it in a quiet window.

const QTY = 'DECIMAL(15,3)';
const COST = 'DECIMAL(19,6)';

// [table, column, type, NOT NULL default clause, check expression or null]
const COLUMNS = [
  ['items', 'min_stock', QTY, 'NOT NULL DEFAULT 0', 'min_stock >= 0'],
  ['stocks', 'quantity', QTY, 'NOT NULL DEFAULT 0', 'quantity >= 0'],
  ['inventory_transaction_details', 'quantity', QTY, 'NOT NULL', 'quantity > 0'],
  ['stock_transfer_details', 'quantity', QTY, 'NOT NULL', 'quantity > 0'],
  ['stock_opname_details', 'system_qty', QTY, 'NOT NULL', 'system_qty >= 0'],
  ['stock_opname_details', 'physical_qty', QTY, 'NOT NULL', 'physical_qty >= 0'],
  ['invoice_details', 'quantity', QTY, 'NOT NULL', 'quantity > 0'],
  // chk_invoice_details_received is already a named table-level check: MODIFY keeps it on both engines.
  ['invoice_details', 'received_quantity', QTY, 'NOT NULL DEFAULT 0', null],
  ['invoice_details', 'closed_quantity', QTY, 'NOT NULL DEFAULT 0', null],
  ['item_return_details', 'quantity', QTY, 'NOT NULL', 'quantity > 0'],
  ['stock_mutations', 'quantity', QTY, 'NOT NULL', 'quantity > 0'],
  ['inventory_cost_layers', 'quantity_received', QTY, 'NOT NULL', 'quantity_received > 0'],
  [
    'inventory_cost_layers',
    'quantity_remaining',
    QTY,
    'NOT NULL',
    'quantity_remaining >= 0 AND quantity_remaining <= quantity_received'
  ],
  ['inventory_cost_layers', 'unit_cost', COST, 'NOT NULL', 'unit_cost >= 0'],
  ['inventory_cost_allocations', 'quantity', QTY, 'NOT NULL', 'quantity > 0'],
  ['inventory_cost_allocations', 'unit_cost', COST, 'NOT NULL', 'unit_cost >= 0']
];

// [table, column, type, expression, after]
const GENERATED = [
  ['inventory_transaction_details', 'total_price', 'DECIMAL(15,2)', 'quantity * unit_price', 'unit_price'],
  ['invoice_details', 'amount', 'DECIMAL(15,2)', 'quantity * unit_price', 'unit_price'],
  ['item_return_details', 'total_cost', 'DECIMAL(15,2)', 'quantity * unit_cost', 'unit_cost'],
  ['inventory_cost_allocations', 'total_cost', 'DECIMAL(15,2)', 'quantity * unit_cost', 'unit_cost'],
  ['stock_opname_details', 'difference', null, 'physical_qty - system_qty', 'physical_qty']
];

async function isMariaDb(knex) {
  const [rows] = await knex.raw('SELECT VERSION() AS v');
  return /mariadb/i.test(rows[0].v);
}

async function checkClauses(knex, table, mariadb) {
  const sql = mariadb
    ? `SELECT CONSTRAINT_NAME AS name, CHECK_CLAUSE AS clause FROM information_schema.CHECK_CONSTRAINTS
       WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = ?`
    : `SELECT cc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS clause
       FROM information_schema.CHECK_CONSTRAINTS cc
       JOIN information_schema.TABLE_CONSTRAINTS tc
         ON tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA AND tc.CONSTRAINT_NAME = cc.CONSTRAINT_NAME
       WHERE cc.CONSTRAINT_SCHEMA = DATABASE() AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK'`;
  const [rows] = await knex.raw(sql, [table]);
  return rows;
}

function mentions(clause, column) {
  return new RegExp(`(^|[^a-z0-9_])${column}([^a-z0-9_]|$)`, 'i').test(clause);
}

async function convert(knex, { qtyType, costType, differenceType }) {
  const mariadb = await isMariaDb(knex);
  const typeFor = (type) => (type === QTY ? qtyType : costType);

  for (const [table, column] of GENERATED) {
    await knex.raw(`ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``);
  }

  const tables = [...new Set(COLUMNS.map(([table]) => table))];
  for (const table of tables) {
    const modifies = COLUMNS.filter(([t]) => t === table).map(
      ([, column, type, nullDefault]) => `MODIFY COLUMN \`${column}\` ${typeFor(type)} ${nullDefault}`
    );
    await knex.raw(`ALTER TABLE \`${table}\` ${modifies.join(', ')}`);
  }

  for (const [table, column, type, expression, after] of GENERATED) {
    const columnType = type ?? differenceType;
    await knex.raw(
      `ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${columnType} GENERATED ALWAYS AS (${expression}) STORED AFTER \`${after}\``
    );
  }

  for (const table of tables) {
    const clauses = await checkClauses(knex, table, mariadb);
    for (const [, column, , , check] of COLUMNS.filter(([t]) => t === table)) {
      if (!check) continue;
      if (clauses.some(({ clause }) => mentions(clause, column))) continue;
      await knex.raw(`ALTER TABLE \`${table}\` ADD CONSTRAINT \`chk_${table}_${column}\` CHECK (${check})`);
    }
  }
}

export async function up(knex) {
  await convert(knex, { qtyType: QTY, costType: COST, differenceType: QTY });
}

// Going back truncates any fractional quantity, so refuse instead of silently losing stock.
export async function down(knex) {
  for (const [table, column, type] of COLUMNS) {
    if (type !== QTY) continue;
    const [rows] = await knex.raw(
      `SELECT COUNT(*) AS n FROM \`${table}\` WHERE \`${column}\` <> ROUND(\`${column}\`, 0)`
    );
    if (Number(rows[0].n) > 0) {
      throw new Error(`Cannot roll back: ${table}.${column} holds fractional quantities`);
    }
  }
  await convert(knex, { qtyType: 'INT', costType: 'DECIMAL(15,2)', differenceType: 'INT' });
}
