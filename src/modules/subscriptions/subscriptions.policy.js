// Pure subscription rules — no I/O, so they are trivially testable and shared by the service,
// the global guard (src/shared/subscriptions/subscription-guard.js) and the routes.
//
// Lifecycle of a company's subscription (company_subscriptions.status + the period dates):
//
//   TRIAL     auto-started the first time a company is seen (TRIAL_DAYS on TRIAL_PLAN_CODE)
//   ACTIVE    a paid period (MONTHLY / YEARLY), started or extended by confirming an invoice
//   CANCELLED set by super-admin; the company keeps read access only
//
// The effective state also depends on the clock:
//   now <= period_end                  -> TRIAL / ACTIVE (everything the plan allows)
//   period_end < now <= end + GRACE    -> GRACE   (still fully usable, frontend should warn)
//   now > period_end + GRACE_DAYS      -> EXPIRED (read-only: every write is 402)

export const FEATURES = Object.freeze({
  STOCK_TRANSFERS: 'stock_transfers',
  OWNER_INSIGHTS: 'owner_insights',
  INTEGRATIONS: 'integrations'
});
export const FEATURE_KEYS = Object.values(FEATURES);

// Quota resources a plan can cap (column = max_<resource>; NULL = unlimited).
export const QUOTA_RESOURCES = ['business_units', 'warehouses', 'users', 'items'];

export const BILLING_CYCLES = ['MONTHLY', 'YEARLY'];
export const TRIAL_PLAN_CODE = 'BISNIS';
export const TRIAL_DAYS = 14;
export const GRACE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

// DATETIME columns are UTC and come back as 'YYYY-MM-DD HH:MM:SS[.mmm]' strings (dateStrings: true).
export function parseDbDate(value) {
  if (value == null) return null;
  if (value instanceof Date) return value;
  const text = String(value);
  return new Date(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`);
}

export function toDbDate(date) {
  return date.toISOString().slice(0, 23).replace('T', ' ');
}

// Calendar months in UTC; a 31 Jan start ends on the last day of February, never in March.
function addMonths(date, months) {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

export function periodEnd(start, cycle) {
  if (cycle === 'MONTHLY') return addMonths(start, 1);
  if (cycle === 'YEARLY') return addMonths(start, 12);
  if (cycle === 'TRIAL') return new Date(start.getTime() + TRIAL_DAYS * DAY_MS);
  throw new Error(`Unknown billing cycle ${cycle}`);
}

export function subscriptionState(subscription, now = new Date()) {
  if (!subscription) return null;
  if (subscription.status === 'CANCELLED') return 'CANCELLED';
  const end = parseDbDate(subscription.current_period_end);
  if (now <= end) return subscription.status; // TRIAL | ACTIVE
  if (now.getTime() <= end.getTime() + GRACE_DAYS * DAY_MS) return 'GRACE';
  return 'EXPIRED';
}

export function isWritableState(state) {
  return state !== 'EXPIRED' && state !== 'CANCELLED';
}

// Whole days left in the current period (negative once it has ended). For the frontend banner.
export function daysRemaining(subscription, now = new Date()) {
  if (!subscription) return null;
  const end = parseDbDate(subscription.current_period_end);
  return Math.ceil((end.getTime() - now.getTime()) / DAY_MS);
}

// features is a JSON column — MariaDB returns it as text, MySQL as an already-decoded array.
export function planFeatures(plan) {
  if (!plan || plan.features == null) return [];
  if (Array.isArray(plan.features)) return plan.features;
  try {
    const parsed = JSON.parse(plan.features);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function hasFeature(plan, feature) {
  return planFeatures(plan).includes(feature);
}

export function quotaLimit(plan, resource) {
  const value = plan?.[`max_${resource}`];
  return value == null ? null : Number(value);
}

// When an invoice for `cycle` is paid: an ACTIVE period that has not ended yet is extended from its
// end (paying early never loses days); anything else (trial, grace, expired, cancelled) starts now.
export function nextPaidPeriod(subscription, cycle, now = new Date()) {
  const currentEnd = subscription ? parseDbDate(subscription.current_period_end) : null;
  const extend = subscription?.status === 'ACTIVE' && currentEnd && currentEnd > now;
  const start = extend ? currentEnd : now;
  return { start, end: periodEnd(start, cycle) };
}

export function priceFor(plan, cycle) {
  const price = cycle === 'YEARLY' ? plan.price_yearly : plan.price_monthly;
  return price == null ? null : String(price);
}
