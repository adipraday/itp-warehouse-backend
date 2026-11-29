import { getBusinessUnitById } from '../auth/business-units-client.js';

// Which company (tenant, the unit a subscription is sold to) a business unit belongs to.
//
// company_id lives in auth-backend; warehouse-backend only sees bu_id/bu_ids in the token (plus
// company_id for an owner). A BU never moves to another company, so the answer is fetched once over
// the service-key channel and stored in business_unit_companies — every later lookup is one indexed
// read, and auth-backend being down only matters for a BU we have never seen before.

export async function findCompanyIdForBu(db, buId) {
  const [rows] = await db.execute('SELECT company_id FROM business_unit_companies WHERE bu_id = ?', [buId]);
  return rows[0] ? Number(rows[0].company_id) : null;
}

export async function rememberBuCompany(db, buId, companyId) {
  await db.execute(
    `INSERT INTO business_unit_companies (bu_id, company_id) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE company_id = VALUES(company_id), resolved_at = CURRENT_TIMESTAMP(3)`,
    [buId, companyId]
  );
}

// Returns the company id, or null when the BU does not exist / has no company. Throws (502, from
// business-units-client) only when auth-backend has to be asked and cannot be reached.
export async function resolveCompanyIdForBu(db, config, buId) {
  if (buId == null) return null;
  const cached = await findCompanyIdForBu(db, buId);
  if (cached != null) return cached;

  const businessUnit = await getBusinessUnitById(config, buId);
  const companyId = businessUnit?.company_id == null ? null : Number(businessUnit.company_id);
  if (companyId != null) await rememberBuCompany(db, buId, companyId);
  return companyId;
}

// The company a request acts for: an owner carries company_id in the token; everyone else is
// placed by their home business unit (admin-bu grants stay inside one company). super-admin and
// callers without a BU have no company -> null.
export async function resolveCompanyIdForContext(db, config, ctx) {
  if (!ctx || !ctx.userId || ctx.role === 'super-admin') return null;
  if (ctx.companyId != null) return Number(ctx.companyId);
  const buId = ctx.buId ?? (Array.isArray(ctx.buIds) && ctx.buIds.length > 0 ? ctx.buIds[0] : null);
  return resolveCompanyIdForBu(db, config, buId);
}

// Usage is counted over every BU of a company, which is only correct once every BU that owns data
// here is in business_unit_companies. Resolves the ones that are not yet (normally none — every BU
// gets mapped the first time one of its users writes something). A BU that cannot be resolved right
// now is skipped and simply tried again next time.
export async function mapUnknownBusinessUnits(db, config, log = null) {
  const [rows] = await db.execute(
    `SELECT DISTINCT bu_id FROM (
       SELECT bu_id FROM warehouses WHERE bu_id IS NOT NULL
       UNION SELECT bu_id FROM items WHERE bu_id IS NOT NULL
     ) known
     WHERE bu_id NOT IN (SELECT bu_id FROM business_unit_companies)`
  );
  for (const { bu_id: buId } of rows) {
    try {
      await resolveCompanyIdForBu(db, config, Number(buId));
    } catch (error) {
      log?.warn?.({ err: error.message, buId }, 'could not resolve company of business unit');
    }
  }
}
