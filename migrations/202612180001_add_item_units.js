// Multi-satuan Fase B (docs/desain-multi-satuan.md).
//
// item_units: extra units of an item besides its base unit (items.unit, the smallest unit). Stock,
// mutations and FIFO stay in base units; a unit only exists on document lines.
//
// Document lines (invoice_details, inventory_transaction_details, stock_transfer_details,
// item_return_details) get a snapshot of the unit used: unit_id (NULL = base unit), unit_name,
// conversion_factor and unit_quantity (quantity in that unit). `quantity` keeps meaning the BASE
// quantity, so every stock path keeps reading it unchanged. unit_price on invoice and inventory
// transaction lines is the price per chosen unit, so their generated amount/total_price becomes
// unit_quantity * unit_price; existing rows get unit_quantity = quantity and factor 1, so their
// amounts do not change.
//
// The one-line-per-item unique keys become one line per (item, unit) through a generated unit_key,
// so "1 DUS + 3 PCS" of one item fits on one document. The new key is added before the old one is
// dropped in the same ALTER: the old key is the index the document FK relies on.
//
// items.allow_decimal: FALSE keeps base quantities whole (the only behaviour until now).

const DETAIL_TABLES = [
  { table: 'invoice_details', docColumn: 'invoice_id', oldKey: 'unique_invoice_item', generated: ['amount', 'unit_price'] },
  {
    table: 'inventory_transaction_details',
    docColumn: 'transaction_id',
    oldKey: 'unique_inventory_transaction_item',
    generated: ['total_price', 'unit_price']
  },
  { table: 'stock_transfer_details', docColumn: 'transfer_id', oldKey: 'unique_transfer_item', generated: null },
  { table: 'item_return_details', docColumn: 'return_id', oldKey: 'unique_return_item', generated: null }
];

export async function up(knex) {
  await knex.raw('ALTER TABLE items ADD COLUMN allow_decimal TINYINT(1) NOT NULL DEFAULT 0 AFTER unit');

  await knex.raw(`
    CREATE TABLE item_units (
      id INT AUTO_INCREMENT PRIMARY KEY,
      item_id INT NOT NULL,
      name VARCHAR(20) NOT NULL,
      conversion_factor DECIMAL(18,4) NOT NULL,
      barcode VARCHAR(64) NULL,
      selling_price DECIMAL(15,2) NULL,
      created_by INT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      deleted_at DATETIME(3) NULL,
      active_name VARCHAR(20) GENERATED ALWAYS AS (IF(deleted_at IS NULL, name, NULL)) STORED,
      UNIQUE KEY unique_item_unit_active_name (item_id, active_name),
      KEY idx_item_units_barcode (barcode),
      CONSTRAINT chk_item_units_factor CHECK (conversion_factor > 1),
      CONSTRAINT chk_item_units_price CHECK (selling_price IS NULL OR selling_price >= 0),
      CONSTRAINT fk_item_units_item FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE RESTRICT
    ) ENGINE=InnoDB
  `);

  for (const { table, docColumn, oldKey, generated } of DETAIL_TABLES) {
    if (generated) await knex.raw(`ALTER TABLE \`${table}\` DROP COLUMN \`${generated[0]}\``);
    await knex.raw(`
      ALTER TABLE \`${table}\`
        ADD COLUMN unit_id INT NULL AFTER item_id,
        ADD COLUMN unit_name VARCHAR(20) NULL AFTER unit_id,
        ADD COLUMN conversion_factor DECIMAL(18,4) NOT NULL DEFAULT 1 AFTER unit_name,
        ADD COLUMN unit_quantity DECIMAL(15,3) NULL AFTER conversion_factor,
        ADD CONSTRAINT fk_${table}_unit FOREIGN KEY (unit_id) REFERENCES item_units(id) ON DELETE RESTRICT
    `);
    await knex.raw(`UPDATE \`${table}\` d JOIN items i ON i.id = d.item_id SET d.unit_quantity = d.quantity, d.unit_name = i.unit`);
    await knex.raw(`
      ALTER TABLE \`${table}\`
        MODIFY COLUMN unit_quantity DECIMAL(15,3) NOT NULL,
        ADD COLUMN unit_key INT GENERATED ALWAYS AS (COALESCE(unit_id, 0)) STORED AFTER unit_quantity,
        ADD CONSTRAINT chk_${table}_unit_quantity CHECK (unit_quantity > 0),
        ADD CONSTRAINT chk_${table}_conversion_factor CHECK (conversion_factor >= 1)
    `);
    await knex.raw(`
      ALTER TABLE \`${table}\`
        ADD UNIQUE KEY unique_${table}_item_unit (${docColumn}, item_id, unit_key),
        DROP INDEX ${oldKey}
    `);
    if (generated) {
      await knex.raw(
        `ALTER TABLE \`${table}\` ADD COLUMN \`${generated[0]}\` DECIMAL(15,2) GENERATED ALWAYS AS (unit_quantity * unit_price) STORED AFTER \`${generated[1]}\``
      );
    }
  }
}

export async function down(knex) {
  const [[multi]] = await knex.raw(`
    SELECT (SELECT COUNT(*) FROM invoice_details WHERE unit_id IS NOT NULL)
         + (SELECT COUNT(*) FROM inventory_transaction_details WHERE unit_id IS NOT NULL)
         + (SELECT COUNT(*) FROM stock_transfer_details WHERE unit_id IS NOT NULL)
         + (SELECT COUNT(*) FROM item_return_details WHERE unit_id IS NOT NULL) AS n`);
  if (Number(multi.n) > 0) throw new Error('Cannot roll back: documents already use non-base units');

  for (const { table, docColumn, oldKey, generated } of [...DETAIL_TABLES].reverse()) {
    if (generated) await knex.raw(`ALTER TABLE \`${table}\` DROP COLUMN \`${generated[0]}\``);
    await knex.raw(`
      ALTER TABLE \`${table}\`
        ADD UNIQUE KEY ${oldKey} (${docColumn}, item_id),
        DROP INDEX unique_${table}_item_unit
    `);
    await knex.raw(`
      ALTER TABLE \`${table}\`
        DROP CONSTRAINT chk_${table}_unit_quantity,
        DROP CONSTRAINT chk_${table}_conversion_factor,
        DROP FOREIGN KEY fk_${table}_unit
    `);
    await knex.raw(`
      ALTER TABLE \`${table}\`
        DROP COLUMN unit_key, DROP COLUMN unit_quantity, DROP COLUMN conversion_factor,
        DROP COLUMN unit_name, DROP COLUMN unit_id
    `);
    if (generated) {
      await knex.raw(
        `ALTER TABLE \`${table}\` ADD COLUMN \`${generated[0]}\` DECIMAL(15,2) GENERATED ALWAYS AS (quantity * unit_price) STORED AFTER \`${generated[1]}\``
      );
    }
  }

  await knex.raw('DROP TABLE item_units');
  await knex.raw('ALTER TABLE items DROP COLUMN allow_decimal');
}
