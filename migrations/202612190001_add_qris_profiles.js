// QRIS Fase 1 (docs/desain-qris.md §4): the store's own static QRIS, shown at the register.
//
// qris_profiles: one QR per warehouse, or one BU-wide default (warehouse_id NULL). The register
// uses its warehouse's profile first, then the BU default. Only the decoded EMV text is stored,
// never an image: the apps draw the QR themselves. `scope_key` makes "one profile per warehouse,
// one default per BU" a plain unique key (a UNIQUE over a NULL column would allow many defaults).
//
// payments.reference: the payment's own reference (e.g. the last digits of a QRIS transaction),
// optional for every method.

export async function up(knex) {
  await knex.raw(`
    CREATE TABLE qris_profiles (
      id INT AUTO_INCREMENT PRIMARY KEY,
      bu_id INT NOT NULL,
      warehouse_id INT NULL,
      qr_string VARCHAR(512) NOT NULL,
      merchant_name VARCHAR(64) NOT NULL,
      merchant_city VARCHAR(32) NULL,
      nmid VARCHAR(32) NULL,
      active TINYINT(1) NOT NULL DEFAULT 1,
      created_by INT NULL,
      updated_by INT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      scope_key VARCHAR(32) GENERATED ALWAYS AS (CONCAT(bu_id, ':', COALESCE(warehouse_id, 'bu'))) STORED,
      UNIQUE KEY unique_qris_profile_scope (scope_key),
      KEY idx_qris_profiles_bu (bu_id),
      CONSTRAINT fk_qris_profiles_warehouse FOREIGN KEY (warehouse_id) REFERENCES warehouses(id) ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);

  await knex.raw('ALTER TABLE payments ADD COLUMN reference VARCHAR(64) NULL AFTER payment_method');
}

export async function down(knex) {
  await knex.raw('ALTER TABLE payments DROP COLUMN reference');
  await knex.raw('DROP TABLE qris_profiles');
}
