// Reads a company's warehouse subscription and its plan's entitlements from billing-api (admin
// center): GET <BILLING_API_URL>/internal/entitlements?company_id=&service_code=warehouse with the
// shared key in X-Service-Key (billing's INTERNAL_SERVICE_KEY = our BILLING_SERVICE_KEY).
//
// Cached per company: a plan change in the console reaches enforcement within `ttlMs`. A failure is
// cached only briefly, and NEVER throws — callers get { available: false } and fail open, because
// billing being down must not stop a warehouse from receiving goods.

const SERVICE_CODE = 'warehouse';

export function isBillingConfigured(config) {
  return Boolean(config?.BILLING_API_URL && config?.BILLING_SERVICE_KEY);
}

export function createBillingClient(
  config,
  { ttlMs = 60_000, failureTtlMs = 15_000, timeoutMs = 4000, now = Date.now, fetchImpl = globalThis.fetch } = {}
) {
  const cache = new Map();

  async function fetchEntitlements(companyId) {
    const url = new URL('/internal/entitlements', config.BILLING_API_URL);
    url.searchParams.set('company_id', String(companyId));
    url.searchParams.set('service_code', SERVICE_CODE);
    const response = await fetchImpl(url, {
      headers: { 'X-Service-Key': config.BILLING_SERVICE_KEY },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) throw new Error(`billing-api GET /internal/entitlements returned ${response.status}`);
    const body = await response.json();
    const data = body?.data ?? {};
    return { available: true, subscription: data.subscription ?? null, entitlements: data.entitlements ?? null };
  }

  /**
   * { available: true, subscription: {id, status, plan_id, plan_name, started_on, ended_on,
   *   trial_ends_on, trial_days_left, access: 'full' | 'read_only'} | null,
   *   entitlements: object | null }  or  { available: false } when billing is not configured / unreachable.
   */
  async function getCompanyEntitlements(companyId, log = null) {
    if (!isBillingConfigured(config) || companyId == null) return { available: false };

    const hit = cache.get(companyId);
    if (hit && hit.expiresAt > now()) return hit.value;

    try {
      const value = await fetchEntitlements(companyId);
      cache.set(companyId, { value, expiresAt: now() + ttlMs });
      return value;
    } catch (error) {
      log?.warn?.({ err: error.message, companyId }, 'billing-api entitlements unavailable');
      const value = { available: false };
      cache.set(companyId, { value, expiresAt: now() + failureTtlMs });
      return value;
    }
  }

  return { getCompanyEntitlements, clear: () => cache.clear() };
}
