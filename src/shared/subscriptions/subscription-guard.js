import { FEATURES } from '../../modules/subscriptions/subscriptions.policy.js';
import { assertFeature, assertQuota, assertWritable, getEntitlements } from '../../modules/subscriptions/subscriptions.service.js';
import { mapUnknownBusinessUnits, resolveCompanyIdForBu, resolveCompanyIdForContext } from './company-resolver.js';

// Subscription enforcement (2026-11-29). Three kinds of checks, all answered with 402 so the
// frontend can show "perpanjang / upgrade paket" instead of a permission error:
//
//   1. state    an EXPIRED or CANCELLED subscription makes the company read-only: every write is
//               refused, every read still works (they can always see and export their own data).
//   2. feature  routes that belong to a feature some plans do not include (FEATURE_RULES).
//   3. quota    adding a warehouse / item over the plan's cap — called from those routes directly
//               via enforceQuota(), because only they know how many are being added and to which BU.
//
// Off unless SUBSCRIPTION_ENFORCEMENT=on, so deploying this changes nothing for existing customers
// until super-admin has put every company on the right plan. super-admin is never limited.
//
// Fail-open on infrastructure trouble: if the company of a caller cannot be determined (auth-backend
// unreachable for a BU we have never seen, or a caller with no BU at all) the request goes through.
// Billing must never be the reason a warehouse cannot receive goods during an outage.

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Never gated: managing / paying for the subscription itself, the plan catalogue, internal
// service calls, the caller's own status, and per-device housekeeping (push token, inbox read
// marks) that is not business data.
const EXEMPT_PREFIXES = [
  '/api/subscription',
  '/api/subscription-plans',
  '/api/admin',
  '/api/internal',
  '/api/me',
  '/api/device-tokens',
  '/api/notifications'
];

// writesOnly: a company that downgrades can still read the history it created on a bigger plan.
export const FEATURE_RULES = [
  { prefix: '/api/stock-transfers', feature: FEATURES.STOCK_TRANSFERS, writesOnly: true },
  { prefix: '/api/dashboard/branches', feature: FEATURES.OWNER_INSIGHTS },
  { prefix: '/api/dashboard/unusual-activity', feature: FEATURES.OWNER_INSIGHTS },
  { prefix: '/api/dashboard/aging', feature: FEATURES.OWNER_INSIGHTS },
  { prefix: '/api/dashboard/stuck-queue', feature: FEATURES.OWNER_INSIGHTS },
  { prefix: '/api/dashboard/cash-variance', feature: FEATURES.OWNER_INSIGHTS }
];

// API-key identities (partner read access, ERP filing item requests) are the "integrations" feature.
const INTEGRATION_ROLES = ['integration-readonly', 'integration-requester'];

function matches(path, prefix) {
  return path === prefix || path.startsWith(`${prefix}/`);
}

export function isEnforced(config) {
  return String(config?.SUBSCRIPTION_ENFORCEMENT ?? 'off').toLowerCase() === 'on';
}

// What a request needs from the subscription: { write: boolean, features: string[] }, or null
// when it needs nothing (so the common read path costs no database query at all).
export function requirementsFor(method, url, role) {
  const path = url.split('?')[0];
  if (!path.startsWith('/api/')) return null;
  if (EXEMPT_PREFIXES.some((prefix) => matches(path, prefix))) return null;

  const isWrite = WRITE_METHODS.has(method);
  const features = FEATURE_RULES.filter((rule) => matches(path, rule.prefix) && (!rule.writesOnly || isWrite)).map(
    (rule) => rule.feature
  );
  if (INTEGRATION_ROLES.includes(role)) features.push(FEATURES.INTEGRATIONS);

  if (!isWrite && features.length === 0) return null;
  return { write: isWrite, features };
}

async function companyIdOrNull(request, resolve) {
  try {
    return await resolve();
  } catch (error) {
    request.log.warn({ err: error.message }, 'subscription check skipped: company could not be resolved');
    return null;
  }
}

export function createSubscriptionGuard(app) {
  return async function subscriptionGuard(request) {
    if (!isEnforced(app.config)) return;
    const ctx = request.userContext;
    if (!ctx || !ctx.userId || ctx.role === 'super-admin') return;

    const requirements = requirementsFor(request.method, request.url, ctx.role);
    if (!requirements) return;

    const companyId = await companyIdOrNull(request, () => resolveCompanyIdForContext(app.db, app.config, ctx));
    if (companyId == null) return;

    const entitlements = await getEntitlements(app.db, companyId);
    request.subscription = entitlements;

    if (requirements.write) assertWritable(entitlements);
    for (const feature of requirements.features) assertFeature(entitlements, feature);
  };
}

// preHandler (not onRequest): runs after the route's own role guard / scope checks, so a caller who
// is not allowed to do something at all still gets the 403, not a 402 about their plan.
export async function registerSubscriptionGuard(app) {
  app.addHook('preHandler', createSubscriptionGuard(app));
}

/**
 * Quota check for a route that ADDS `adding` of `resource` ('warehouses' | 'items') to business
 * unit `buId` (defaults to the caller's own company). No-op when enforcement is off or for
 * super-admin. Throws 402 SUBSCRIPTION_QUOTA_EXCEEDED when the plan's cap would be passed.
 */
export async function enforceQuota(app, request, resource, { buId = null, adding = 1 } = {}) {
  if (!isEnforced(app.config)) return;
  const ctx = request.userContext;
  if (!ctx || !ctx.userId || ctx.role === 'super-admin') return;

  const companyId = await companyIdOrNull(request, () =>
    buId != null ? resolveCompanyIdForBu(app.db, app.config, buId) : resolveCompanyIdForContext(app.db, app.config, ctx)
  );
  if (companyId == null) return;

  // Usage is counted per company over the BUs mapped to it — map any not seen yet first.
  await mapUnknownBusinessUnits(app.db, app.config, request.log);
  const entitlements = request.subscription?.companyId === companyId ? request.subscription : await getEntitlements(app.db, companyId);
  assertWritable(entitlements);
  await assertQuota(app.db, entitlements, resource, adding);
}
