// What a company currently uses, counted over every BU mapped to it in business_unit_companies
// (see shared/subscriptions/company-resolver.js). Prices, plans and subscriptions live in billing-api.
//
// users = accounts whose home BU is in the company and that have used the app at least once
// (user_directory is filled from verified tokens — users themselves live in auth-backend), so it is a
// lower bound, shown for information. Creating users is capped (if at all) in auth-backend.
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
