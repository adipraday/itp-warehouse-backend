// Paket langganan pindah ke billing-api (2026-11-30). The first version (202611290001) kept its own
// plan catalogue, subscriptions and invoices here, which duplicated billing-api (admin center): two
// price lists and two invoices for the same customer. Billing now owns prices, subscriptions,
// invoices, payments and overdue handling; each billing plan carries `entitlements` (limits and
// features) that this service reads over GET /internal/entitlements and enforces.
//
// Dropped: subscription_plans, company_subscriptions, subscription_invoices (never used in
// production — enforcement was off and nothing was billed from them).
// Kept: business_unit_companies (bu_id -> company_id cache), still needed to know whose limits apply.
//
// down is deliberately a no-op: the local catalogue is retired, not something to come back to. Rolling
// back further (202611290001's down) drops whatever is left with DROP TABLE IF EXISTS, so it still works.
export async function up(knex) {
  await knex.raw('DROP TABLE IF EXISTS subscription_invoices');
  await knex.raw('DROP TABLE IF EXISTS company_subscriptions');
  await knex.raw('DROP TABLE IF EXISTS subscription_plans');
}

export async function down() {}
