import { AppError, BadRequestError, ConflictError, PaymentRequiredError } from '../../shared/errors/app-error.js';
import { mapUnknownBusinessUnits, resolveCompanyIdForContext } from '../../shared/subscriptions/company-resolver.js';
import { QUOTA_RESOURCES, hasFeature, normalizeEntitlements, quotaLimit } from '../../shared/subscriptions/entitlements.js';
import * as repository from './subscriptions.repository.js';

// Plans, prices, invoices and payments are billing-api's (admin center). This module only answers
// "what may this company use, and how much of it does it use" — for the Paket page and for the 402
// checks in shared/subscriptions/subscription-guard.js.

/**
 * Entitlements as enforced: { companyId, available, subscription, entitlements } where `entitlements`
 * is normalized (entitlements.js). `enforceable` is false when there is nothing to enforce — billing
 * unreachable/not configured, no live subscription, or a plan without limits — and callers then let
 * the request through.
 */
export async function getEntitlements(billing, companyId, log = null) {
  const result = await billing.getCompanyEntitlements(companyId, log);
  const entitlements = normalizeEntitlements(result.available ? result.entitlements : null);
  return {
    companyId,
    available: result.available,
    subscription: result.available ? result.subscription : null,
    entitlements,
    enforceable: result.available && result.subscription != null && entitlements.limited
  };
}

function usageWithLimits(entitlements, usage) {
  return Object.fromEntries(
    QUOTA_RESOURCES.map((resource) => {
      const limit = quotaLimit(entitlements, resource);
      const used = usage[resource];
      return [resource, { used, limit, remaining: limit == null ? null : Math.max(limit - used, 0) }];
    })
  );
}

// GET /api/subscription — the caller's company: billing subscription (plan name, status), the plan's
// limits and features, and current usage.
export async function getCurrentSubscription(db, config, billing, ctx, { log = null } = {}) {
  const companyId = await resolveCompanyIdForContext(db, config, ctx);
  if (companyId == null) {
    throw new BadRequestError('NO_COMPANY', 'This account is not part of a company');
  }
  const current = await getEntitlements(billing, companyId, log);
  await mapUnknownBusinessUnits(db, config, log);
  const usage = await repository.countUsage(db, companyId);
  return {
    data: {
      company_id: companyId,
      billing_available: current.available,
      subscription: current.subscription,
      limited: current.enforceable,
      features: current.entitlements.features,
      usage: usageWithLimits(current.entitlements, usage)
    }
  };
}

// Which limits of a plan the company is already over. Empty = it fits. Downgrades never delete anything, so
// without this a trial with 3 warehouses could buy the 1-warehouse plan and keep using all three.
export function overLimits(planEntitlements, usage) {
  const { limits } = normalizeEntitlements(planEntitlements);
  return QUOTA_RESOURCES.filter((resource) => limits[resource] != null && usage[resource] > limits[resource]).map((resource) => ({
    resource,
    limit: limits[resource],
    used: usage[resource]
  }));
}

async function companyUsage(db, config, companyId, log) {
  await mapUnknownBusinessUnits(db, config, log);
  return repository.countUsage(db, companyId);
}

async function requireCompanyId(db, config, ctx) {
  const companyId = await resolveCompanyIdForContext(db, config, ctx);
  if (companyId == null) throw new BadRequestError('NO_COMPANY', 'This account is not part of a company');
  return companyId;
}

const withFit = (billing, usage) => ({
  ...billing,
  plans: billing.plans.map((plan) => ({ ...plan, over_limits: overLimits(plan.entitlements, usage) }))
});

// GET /api/subscription/plans — plans on sale (only while on a trial) and the invoice to pay. null data when
// this server may not ask billing for it.
export async function getPlanChoice(db, config, billing, ctx, { log = null } = {}) {
  const companyId = await requireCompanyId(db, config, ctx);
  const current = await billing.getCustomerBilling(companyId);
  if (!current) return { data: null };
  return { data: withFit(current, await companyUsage(db, config, companyId, log)) };
}

export async function choosePlan(db, config, billing, ctx, planId, { log = null } = {}) {
  const companyId = await requireCompanyId(db, config, ctx);
  const current = await billing.getCustomerBilling(companyId);
  if (!current) throw new AppError(503, 'BILLING_UNAVAILABLE', 'Pilih paket belum tersedia. Hubungi kami untuk berlangganan.');
  const usage = await companyUsage(db, config, companyId, log);
  const plan = current.plans.find((candidate) => candidate.id === planId);
  const over = plan ? overLimits(plan.entitlements, usage) : [];
  if (over.length > 0) {
    throw new ConflictError('PLAN_TOO_SMALL', `Paket ${plan.name} tidak cukup untuk pemakaian Anda sekarang. Pilih paket yang lebih besar.`, over);
  }
  return { data: withFit(await billing.choosePlan(companyId, planId), usage) };
}

// GET /internal/usage — billing-api, to offer a new customer a plan that is big enough.
export async function getCompanyUsage(db, config, companyId, { log = null } = {}) {
  return { data: await companyUsage(db, config, companyId, log) };
}

// A finished trial may look and export, not add or change. Only `access: 'read_only'` from billing
// blocks: an older billing-api without the field, or an unreachable one, never does.
export function assertWritable(current) {
  if (current.subscription?.access !== 'read_only') return;
  throw new PaymentRequiredError(
    'SUBSCRIPTION_TRIAL_EXPIRED',
    'Masa coba gratis sudah berakhir. Data Anda aman dan tetap bisa dilihat; pilih paket untuk mencatat lagi.',
    [{ company_id: current.companyId, plan: current.subscription.plan_name ?? null, trial_ends_on: current.subscription.trial_ends_on ?? null }]
  );
}

export function assertFeature(current, feature) {
  if (!current.enforceable || hasFeature(current.entitlements, feature)) return;
  throw new PaymentRequiredError(
    'SUBSCRIPTION_FEATURE_NOT_AVAILABLE',
    `Fitur "${feature}" tidak termasuk dalam paket ${current.subscription?.plan_name ?? 'Anda'}. Upgrade paket untuk memakainya.`,
    [{ company_id: current.companyId, plan: current.subscription?.plan_name ?? null, feature }]
  );
}

// Blocks ADDING `adding` more of `resource` past the plan's cap. Never blocks edits or deletes: a
// company that moves to a smaller plan keeps what it has, it just cannot add more.
export async function assertQuota(db, current, resource, adding = 1) {
  const limit = quotaLimit(current.entitlements, resource);
  if (!current.enforceable || limit == null || adding <= 0) return;
  const usage = await repository.countUsage(db, current.companyId);
  if (usage[resource] + adding <= limit) return;
  const plan = current.subscription?.plan_name ?? '-';
  throw new PaymentRequiredError(
    'SUBSCRIPTION_QUOTA_EXCEEDED',
    `Paket ${plan} maksimal ${limit} ${resource} (terpakai ${usage[resource]}). Upgrade paket untuk menambah lagi.`,
    [{ company_id: current.companyId, plan, resource, limit, used: usage[resource], adding }]
  );
}
