// What a company's plan lets it use. The plan, its price and the subscription live in billing-api
// (admin center); each billing plan for service `warehouse` carries an `entitlements` JSON object that
// this service reads (billing-client.js) and enforces (subscription-guard.js). Billing never interprets
// it, so the keys below ARE the contract — keep them in sync with the admin console's plan editor
// (admin center frontend: src/features/billing/plans/warehouseEntitlements.ts).
//
//   { "max_warehouses": 5, "max_items": null, "max_users": 15, "max_business_units": 3,
//     "features": ["stock_transfers", "owner_insights"] }          null / missing = unlimited

export const FEATURES = Object.freeze({
  STOCK_TRANSFERS: 'stock_transfers',
  OWNER_INSIGHTS: 'owner_insights',
  INTEGRATIONS: 'integrations'
});
export const FEATURE_KEYS = Object.values(FEATURES);

// resource name used in usage counts and 402 details -> entitlements key
export const QUOTA_KEYS = Object.freeze({
  warehouses: 'max_warehouses',
  items: 'max_items',
  users: 'max_users',
  business_units: 'max_business_units'
});
export const QUOTA_RESOURCES = Object.keys(QUOTA_KEYS);

function toLimit(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : null;
}

// Normalized view: { limits: { warehouses, items, users, business_units }, features: [] }.
// `raw` null (plan without entitlements) = no limits at all, every feature on: billing did not ask
// for any restriction. An unknown / malformed value is read as "unlimited" rather than "zero" —
// a typo in the console must never lock a paying customer out.
export function normalizeEntitlements(raw) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { limited: false, limits: Object.fromEntries(QUOTA_RESOURCES.map((r) => [r, null])), features: [...FEATURE_KEYS] };
  }
  const features = Array.isArray(raw.features) ? raw.features.filter((f) => FEATURE_KEYS.includes(f)) : [];
  return {
    limited: true,
    limits: Object.fromEntries(QUOTA_RESOURCES.map((r) => [r, toLimit(raw[QUOTA_KEYS[r]])])),
    features
  };
}

export function hasFeature(entitlements, feature) {
  return entitlements.features.includes(feature);
}

export function quotaLimit(entitlements, resource) {
  return entitlements.limits[resource] ?? null;
}
