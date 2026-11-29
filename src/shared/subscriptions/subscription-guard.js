import { FEATURES } from './entitlements.js';
import { isBillingConfigured } from './billing-client.js';
import { assertFeature, assertQuota, getEntitlements } from '../../modules/subscriptions/subscriptions.service.js';
import { mapUnknownBusinessUnits, resolveCompanyIdForBu, resolveCompanyIdForContext } from './company-resolver.js';

// Plan limits (2026-11-30, billing-api owns plans). Two kinds of checks, both answered with 402 so the
// frontend can offer "upgrade paket" instead of a permission error:
//
//   1. feature  routes that belong to a feature some plans do not include (FEATURE_RULES).
//   2. quota    adding a warehouse / item over the plan's cap — called from those routes directly via
//               enforceQuota(), because only they know how many are added and to which BU.
//
// Not here: non-payment. Billing's overdue handling switches an unpaid company off in auth-backend
// (nobody in it can log in), so there is no "expired / read-only" state to enforce in this service.
//
// Off unless SUBSCRIPTION_ENFORCEMENT=on AND billing is configured (BILLING_API_URL + BILLING_SERVICE_KEY).
// super-admin is never limited. Fail-open everywhere: unknown company, billing unreachable, no live
// subscription, or a plan without entitlements all let the request through.

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// writesOnly: a company that moved to a smaller plan can still read the history it created before.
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
  return String(config?.SUBSCRIPTION_ENFORCEMENT ?? 'off').toLowerCase() === 'on' && isBillingConfigured(config);
}

// The features a request needs; an empty list = nothing to check (no DB or billing call at all).
export function requiredFeatures(method, url, role) {
  const path = url.split('?')[0];
  if (!path.startsWith('/api/')) return [];
  const isWrite = WRITE_METHODS.has(method);
  const features = FEATURE_RULES.filter((rule) => matches(path, rule.prefix) && (!rule.writesOnly || isWrite)).map(
    (rule) => rule.feature
  );
  if (INTEGRATION_ROLES.includes(role)) features.push(FEATURES.INTEGRATIONS);
  return features;
}

async function companyIdOrNull(request, resolve) {
  try {
    return await resolve();
  } catch (error) {
    request.log.warn({ err: error.message }, 'plan check skipped: company could not be resolved');
    return null;
  }
}

export function createSubscriptionGuard(app) {
  return async function subscriptionGuard(request) {
    if (!isEnforced(app.config)) return;
    const ctx = request.userContext;
    if (!ctx || !ctx.userId || ctx.role === 'super-admin') return;

    const features = requiredFeatures(request.method, request.url, ctx.role);
    if (features.length === 0) return;

    const companyId = await companyIdOrNull(request, () => resolveCompanyIdForContext(app.db, app.config, ctx));
    if (companyId == null) return;

    const current = await getEntitlements(app.billing, companyId, request.log);
    request.entitlements = current;
    for (const feature of features) assertFeature(current, feature);
  };
}

// preHandler (not onRequest): runs after the route's own role guard / scope checks, so a caller who is
// not allowed to do something at all still gets the 403, not a 402 about their plan.
export async function registerSubscriptionGuard(app) {
  app.addHook('preHandler', createSubscriptionGuard(app));
}

/**
 * Quota check for a route that ADDS `adding` of `resource` ('warehouses' | 'items') to business unit
 * `buId` (defaults to the caller's own company). No-op when enforcement is off or for super-admin.
 * Throws 402 SUBSCRIPTION_QUOTA_EXCEEDED when the plan's cap would be passed.
 */
export async function enforceQuota(app, request, resource, { buId = null, adding = 1 } = {}) {
  if (!isEnforced(app.config)) return;
  const ctx = request.userContext;
  if (!ctx || !ctx.userId || ctx.role === 'super-admin') return;

  const companyId = await companyIdOrNull(request, () =>
    buId != null ? resolveCompanyIdForBu(app.db, app.config, buId) : resolveCompanyIdForContext(app.db, app.config, ctx)
  );
  if (companyId == null) return;

  const current =
    request.entitlements?.companyId === companyId ? request.entitlements : await getEntitlements(app.billing, companyId, request.log);
  if (!current.enforceable) return;

  // Usage is counted per company over the BUs mapped to it — map any not seen yet first.
  await mapUnknownBusinessUnits(app.db, app.config, request.log);
  await assertQuota(app.db, current, resource, adding);
}
