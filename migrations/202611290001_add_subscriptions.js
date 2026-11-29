// Paket langganan & harga (2026-11-29, requested): Warkas is sold per COMPANY (the top-level tenant
// in auth-backend — 1 company -> many business units -> many warehouses). Each company has exactly
// one current subscription to one plan; the plan decides the price and what the company may use:
// quotas (warehouses, items, users, business units) and features (stock transfers, owner insights,
// API/ERP integrations). Payment is manual for now: super-admin records an invoice, confirms it once
// the transfer has arrived, and confirming extends the subscription period.
//
// Tables:
//   subscription_plans        the catalogue (price + limits). Editable by super-admin, never deleted
//                             (is_active = 0 hides a plan from the public catalogue instead).
//   business_unit_companies   local cache of bu_id -> company_id. company_id lives in auth-backend and
//                             a BU never changes company, so it is resolved once over the service-key
//                             channel and kept (see src/shared/subscriptions/company-resolver.js).
//   company_subscriptions     one row per company: plan, cycle, period, status.
//   subscription_invoices     billing records (PENDING -> PAID | CANCELLED). Amount is snapshotted from
//                             the plan at creation, so a later price change never rewrites history.
//
// Limits: NULL = unlimited. Prices in IDR, DECIMAL(15,2) like every other money column here.
export async function up(knex) {
  await knex.raw(`
    CREATE TABLE subscription_plans (
      id INT AUTO_INCREMENT PRIMARY KEY,
      code VARCHAR(30) NOT NULL UNIQUE,
      name VARCHAR(100) NOT NULL,
      description TEXT NULL,
      price_monthly DECIMAL(15,2) NOT NULL,
      price_yearly DECIMAL(15,2) NULL,
      max_business_units INT NULL,
      max_warehouses INT NULL,
      max_users INT NULL,
      max_items INT NULL,
      features JSON NOT NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      sort_order INT NOT NULL DEFAULT 0,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      CONSTRAINT chk_subscription_plans_price CHECK (price_monthly >= 0 AND (price_yearly IS NULL OR price_yearly >= 0))
    ) ENGINE=InnoDB
  `);

  await knex.raw(`
    CREATE TABLE business_unit_companies (
      bu_id INT NOT NULL PRIMARY KEY,
      company_id INT NOT NULL,
      resolved_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY idx_business_unit_companies_company (company_id)
    ) ENGINE=InnoDB
  `);

  await knex.raw(`
    CREATE TABLE company_subscriptions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL UNIQUE,
      company_name VARCHAR(150) NULL,
      plan_id INT NOT NULL,
      status VARCHAR(20) NOT NULL,
      billing_cycle VARCHAR(20) NOT NULL,
      current_period_start DATETIME(3) NOT NULL,
      current_period_end DATETIME(3) NOT NULL,
      notes TEXT NULL,
      updated_by INT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      KEY idx_company_subscriptions_period_end (current_period_end),
      CONSTRAINT fk_company_subscriptions_plan FOREIGN KEY (plan_id) REFERENCES subscription_plans(id) ON DELETE RESTRICT,
      CONSTRAINT chk_company_subscriptions_status CHECK (status IN ('TRIAL', 'ACTIVE', 'CANCELLED')),
      CONSTRAINT chk_company_subscriptions_cycle CHECK (billing_cycle IN ('TRIAL', 'MONTHLY', 'YEARLY'))
    ) ENGINE=InnoDB
  `);

  await knex.raw(`
    CREATE TABLE subscription_invoices (
      id INT AUTO_INCREMENT PRIMARY KEY,
      invoice_number VARCHAR(50) NULL UNIQUE,
      company_id INT NOT NULL,
      plan_id INT NOT NULL,
      billing_cycle VARCHAR(20) NOT NULL,
      amount DECIMAL(15,2) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      due_date DATE NULL,
      payment_reference VARCHAR(150) NULL,
      paid_at DATETIME(3) NULL,
      period_start DATETIME(3) NULL,
      period_end DATETIME(3) NULL,
      notes TEXT NULL,
      created_by INT NULL,
      confirmed_by INT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      KEY idx_subscription_invoices_company (company_id, created_at),
      KEY idx_subscription_invoices_status (status),
      CONSTRAINT fk_subscription_invoices_plan FOREIGN KEY (plan_id) REFERENCES subscription_plans(id) ON DELETE RESTRICT,
      CONSTRAINT chk_subscription_invoices_status CHECK (status IN ('PENDING', 'PAID', 'CANCELLED')),
      CONSTRAINT chk_subscription_invoices_cycle CHECK (billing_cycle IN ('MONTHLY', 'YEARLY')),
      CONSTRAINT chk_subscription_invoices_amount CHECK (amount >= 0)
    ) ENGINE=InnoDB
  `);

  // Launch catalogue. Yearly = 10x monthly (2 months free). Prices/limits are data, change them with
  // PUT /api/subscription-plans/:id — no deploy needed.
  await knex.raw(
    `INSERT INTO subscription_plans
       (code, name, description, price_monthly, price_yearly, max_business_units, max_warehouses, max_users, max_items, features, sort_order)
     VALUES
       ('STARTER', 'Starter', 'Untuk satu toko/gudang: stok, barang masuk/keluar, kasir.', 149000, 1490000, 1, 1, 3, 500, ?, 1),
       ('BISNIS', 'Bisnis', 'Untuk usaha dengan beberapa cabang: transfer stok antar gudang dan owner insights.', 399000, 3990000, 3, 5, 15, NULL, ?, 2),
       ('ENTERPRISE', 'Enterprise', 'Tanpa batas, termasuk integrasi API/ERP.', 999000, 9990000, NULL, NULL, NULL, NULL, ?, 3)`,
    [
      JSON.stringify([]),
      JSON.stringify(['stock_transfers', 'owner_insights']),
      JSON.stringify(['stock_transfers', 'owner_insights', 'integrations'])
    ]
  );
}

export async function down(knex) {
  await knex.raw('DROP TABLE IF EXISTS subscription_invoices');
  await knex.raw('DROP TABLE IF EXISTS company_subscriptions');
  await knex.raw('DROP TABLE IF EXISTS business_unit_companies');
  await knex.raw('DROP TABLE IF EXISTS subscription_plans');
}
