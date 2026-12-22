import { AppError, ConflictError, NotFoundError } from '../errors/app-error.js';

// Reads a company's warehouse subscription and its plan's entitlements from billing-api (admin
// center): GET <BILLING_API_URL>/internal/entitlements?company_id=&service_code=warehouse with the
// shared key in X-Service-Key (billing's INTERNAL_SERVICE_KEY = our BILLING_SERVICE_KEY).
//
// Cached per company: a plan change in the console reaches enforcement within `ttlMs`. A failure is
// cached only briefly, and NEVER throws — callers get { available: false } and fail open, because
// billing being down must not stop a warehouse from receiving goods.

const SERVICE_CODE = 'warehouse';

// What billing refuses with, in the customer's words.
const CUSTOMER_MESSAGES = {
  PAYMENT_IN_PROGRESS: 'Pembayaran untuk tagihan sekarang sudah dimulai. Selesaikan dulu, atau coba ganti paket lagi besok.',
  OFFER_CHANGED: 'Tagihan Anda baru saja berubah. Muat ulang halaman ini, lalu coba lagi.',
  NOT_A_TRIAL: 'Paket Anda sudah aktif. Hubungi kami untuk menggantinya.'
};

const unavailable = () => new AppError(503, 'BILLING_UNAVAILABLE', 'Sistem tagihan sedang tidak bisa dihubungi. Coba lagi sebentar lagi.');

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

  // The customer's own billing page. Unlike the entitlements above these DO throw: the person is looking at
  // the screen and has to know it did not work. null = not configured here.
  async function callCustomer(path, options) {
    if (!config?.BILLING_API_URL || !config?.BILLING_CUSTOMER_KEY) return null;
    let response;
    let body;
    try {
      response = await fetchImpl(new URL(`/internal/customer${path}`, config.BILLING_API_URL), {
        ...options,
        headers: { 'X-Service-Key': config.BILLING_CUSTOMER_KEY, ...(options?.body && { 'Content-Type': 'application/json' }) },
        // Longer than a read: picking a plan also e-mails the invoice.
        signal: AbortSignal.timeout(Math.max(timeoutMs, 15_000))
      });
      body = await response.json();
    } catch {
      throw unavailable();
    }
    if (response.ok) return body.data;
    if (response.status === 404) throw new NotFoundError('Paket tidak ditemukan');
    const code = body?.error?.code;
    if (response.status === 409 && CUSTOMER_MESSAGES[code]) throw new ConflictError(code, CUSTOMER_MESSAGES[code]);
    throw unavailable();
  }

  // Also null for a company without a subscription: nothing to choose, nothing to pay.
  async function getCustomerBilling(companyId) {
    // Someone who just paid comes back to this page: do not keep them read-only for the rest of the minute.
    cache.delete(companyId);
    try {
      return await callCustomer(`/billing?company_id=${encodeURIComponent(companyId)}`);
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  async function choosePlan(companyId, planId) {
    const data = await callCustomer('/plan', { method: 'POST', body: JSON.stringify({ company_id: companyId, plan_id: planId }) });
    cache.delete(companyId);
    return data;
  }

  return { getCompanyEntitlements, getCustomerBilling, choosePlan, clear: () => cache.clear() };
}
