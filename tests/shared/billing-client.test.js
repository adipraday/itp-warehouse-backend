import { describe, it, expect, vi } from 'vitest';
import { createBillingClient, isBillingConfigured } from '../../src/shared/subscriptions/billing-client.js';

const CONFIG = { BILLING_API_URL: 'http://billing.test', BILLING_SERVICE_KEY: 'secret' };
const DATA = {
  company_id: 7,
  service_code: 'warehouse',
  subscription: { id: 4, status: 'active', plan_id: 2, plan_name: 'Starter' },
  entitlements: { max_warehouses: 1 }
};

const ok = (body) => ({ ok: true, status: 200, json: async () => body });

describe('billing client', () => {
  it('is configured only with both URL and key', () => {
    expect(isBillingConfigured(CONFIG)).toBe(true);
    expect(isBillingConfigured({ BILLING_API_URL: 'x' })).toBe(false);
    expect(isBillingConfigured({ BILLING_SERVICE_KEY: 'x' })).toBe(false);
  });

  it('asks /internal/entitlements for the warehouse service with the service key', async () => {
    const fetchImpl = vi.fn(async () => ok({ data: DATA }));
    const client = createBillingClient(CONFIG, { fetchImpl });

    await expect(client.getCompanyEntitlements(7)).resolves.toEqual({
      available: true,
      subscription: DATA.subscription,
      entitlements: DATA.entitlements
    });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe('http://billing.test/internal/entitlements?company_id=7&service_code=warehouse');
    expect(init.headers).toEqual({ 'X-Service-Key': 'secret' });
  });

  it('caches per company until the TTL passes', async () => {
    let clock = 1000;
    const fetchImpl = vi.fn(async () => ok({ data: DATA }));
    const client = createBillingClient(CONFIG, { fetchImpl, ttlMs: 60_000, now: () => clock });

    await client.getCompanyEntitlements(7);
    await client.getCompanyEntitlements(7);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await client.getCompanyEntitlements(8);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    clock += 60_001;
    await client.getCompanyEntitlements(7);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('never throws: an error or non-2xx is { available: false }, cached only briefly', async () => {
    let clock = 0;
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({}) })
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValue(ok({ data: DATA }));
    const log = { warn: vi.fn() };
    const client = createBillingClient(CONFIG, { fetchImpl, failureTtlMs: 15_000, now: () => clock });

    await expect(client.getCompanyEntitlements(7, log)).resolves.toEqual({ available: false });
    await expect(client.getCompanyEntitlements(7, log)).resolves.toEqual({ available: false }); // cached failure
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock += 15_001;
    await expect(client.getCompanyEntitlements(7, log)).resolves.toEqual({ available: false });
    clock += 15_001;
    await expect(client.getCompanyEntitlements(7, log)).resolves.toMatchObject({ available: true });
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('does not call out when billing is not configured', async () => {
    const fetchImpl = vi.fn();
    const client = createBillingClient({ BILLING_API_URL: '', BILLING_SERVICE_KEY: '' }, { fetchImpl });
    await expect(client.getCompanyEntitlements(7)).resolves.toEqual({ available: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('billing client, customer side', () => {
  const CUSTOMER = { ...CONFIG, BILLING_CUSTOMER_KEY: 'customer' };
  const answer = (status, body) => vi.fn(async () => ({ ok: status < 400, status, json: async () => body }));

  it('is null without its own key, and never sends the read-only one', async () => {
    const fetchImpl = vi.fn();
    expect(await createBillingClient(CONFIG, { fetchImpl }).getCustomerBilling(7)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    const ok = answer(200, { data: { plans: [] } });
    expect(await createBillingClient(CUSTOMER, { fetchImpl: ok }).getCustomerBilling(7)).toEqual({ plans: [] });
    expect(ok.mock.calls[0][1].headers['X-Service-Key']).toBe('customer');
  });

  it('picking a plan forgets the cached entitlements', async () => {
    const fetchImpl = vi.fn(async () => ok({ data: DATA }));
    const client = createBillingClient(CUSTOMER, { fetchImpl });
    await client.getCompanyEntitlements(7);
    await client.choosePlan(7, 2);
    await client.getCompanyEntitlements(7);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({ company_id: 7, plan_id: 2 });
  });

  it.each([
    [409, { error: { code: 'PAYMENT_IN_PROGRESS' } }, 409, 'PAYMENT_IN_PROGRESS'],
    [409, { error: { code: 'SELLER_NOT_CONFIGURED', message: 'secret detail' } }, 503, 'BILLING_UNAVAILABLE'],
    [404, {}, 404, 'NOT_FOUND'],
    [401, {}, 503, 'BILLING_UNAVAILABLE']
  ])('billing answering %i becomes something the customer can read', async (status, body, statusCode, code) => {
    const client = createBillingClient(CUSTOMER, { fetchImpl: answer(status, body) });
    await expect(client.choosePlan(7, 2)).rejects.toMatchObject({ statusCode, code });
  });

  it('a company without a subscription has nothing to choose', async () => {
    expect(await createBillingClient(CUSTOMER, { fetchImpl: answer(404, {}) }).getCustomerBilling(7)).toBeNull();
  });

  it('unreachable is an error here, not silence', async () => {
    const client = createBillingClient(CUSTOMER, { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    await expect(client.getCustomerBilling(7)).rejects.toMatchObject({ statusCode: 503 });
  });
});
