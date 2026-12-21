import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as resolver from '../../src/shared/subscriptions/company-resolver.js';
import * as repository from '../../src/modules/subscriptions/subscriptions.repository.js';
import { createSubscriptionGuard, enforceQuota, isBlockedWhenReadOnly, isEnforced, requiredFeatures } from '../../src/shared/subscriptions/subscription-guard.js';

vi.mock('../../src/shared/subscriptions/company-resolver.js');
vi.mock('../../src/modules/subscriptions/subscriptions.repository.js');

const STARTER = { max_warehouses: 1, max_items: 500, max_users: 3, max_business_units: 1, features: [] };
const BISNIS = { max_warehouses: 5, max_items: null, max_users: 15, max_business_units: 3, features: ['stock_transfers', 'owner_insights'] };
const SUB = { id: 4, status: 'active', plan_id: 2, plan_name: 'Starter', started_on: '2026-11-01', ended_on: null };

const CONFIG = { SUBSCRIPTION_ENFORCEMENT: 'on', BILLING_API_URL: 'http://billing.test', BILLING_SERVICE_KEY: 'k' };

function fakeApp({ config = CONFIG, billingResult = { available: true, subscription: SUB, entitlements: STARTER } } = {}) {
  return { db: {}, config, billing: { getCompanyEntitlements: vi.fn(async () => billingResult) } };
}

function request(method, url, ctx = { userId: 5, role: 'admin-bu', buId: 3, buIds: [3] }) {
  return { method, url, userContext: ctx, log: { warn: vi.fn() } };
}

beforeEach(() => {
  vi.resetAllMocks();
  resolver.resolveCompanyIdForContext.mockResolvedValue(7);
  resolver.resolveCompanyIdForBu.mockResolvedValue(7);
  resolver.mapUnknownBusinessUnits.mockResolvedValue();
});

describe('isEnforced', () => {
  it('needs SUBSCRIPTION_ENFORCEMENT=on AND billing configured', () => {
    expect(isEnforced(CONFIG)).toBe(true);
    expect(isEnforced({ ...CONFIG, SUBSCRIPTION_ENFORCEMENT: 'off' })).toBe(false);
    expect(isEnforced({ ...CONFIG, BILLING_SERVICE_KEY: '' })).toBe(false);
    expect(isEnforced({ ...CONFIG, BILLING_API_URL: '' })).toBe(false);
  });
});

describe('requiredFeatures', () => {
  it('plain reads and writes need nothing (no billing call on the hot path)', () => {
    expect(requiredFeatures('GET', '/api/stocks?page=2', 'admin-bu')).toEqual([]);
    expect(requiredFeatures('POST', '/api/sales', 'kasir-sales')).toEqual([]);
    expect(requiredFeatures('GET', '/api/stock-transfers', 'admin-bu')).toEqual([]); // history stays readable
    expect(requiredFeatures('GET', '/api/dashboard/summary', 'owner')).toEqual([]);
  });

  it('feature routes need their feature', () => {
    expect(requiredFeatures('POST', '/api/stock-transfers/4/approve', 'admin-bu')).toEqual(['stock_transfers']);
    expect(requiredFeatures('GET', '/api/dashboard/branches?from=2026-11-01', 'owner')).toEqual(['owner_insights']);
  });

  it('every request of an API-key identity needs the integrations feature', () => {
    expect(requiredFeatures('GET', '/api/stocks', 'integration-readonly')).toEqual(['integrations']);
    expect(requiredFeatures('POST', '/api/item-requests', 'integration-requester')).toEqual(['integrations']);
  });
});

describe('subscription guard hook', () => {
  it('does nothing while enforcement is off', async () => {
    const app = fakeApp({ config: { ...CONFIG, SUBSCRIPTION_ENFORCEMENT: 'off' } });
    await createSubscriptionGuard(app)(request('POST', '/api/stock-transfers'));
    expect(app.billing.getCompanyEntitlements).not.toHaveBeenCalled();
  });

  it('never limits super-admin, and skips reads that need no feature', async () => {
    const app = fakeApp();
    await createSubscriptionGuard(app)(request('POST', '/api/stock-transfers', { userId: 1, role: 'super-admin', buIds: null }));
    await createSubscriptionGuard(app)(request('GET', '/api/sales'));
    expect(app.billing.getCompanyEntitlements).not.toHaveBeenCalled();
  });

  it('feature outside the plan is 402; inside the plan passes', async () => {
    await expect(createSubscriptionGuard(fakeApp())(request('POST', '/api/stock-transfers'))).rejects.toMatchObject({
      statusCode: 402,
      code: 'SUBSCRIPTION_FEATURE_NOT_AVAILABLE',
      details: [expect.objectContaining({ company_id: 7, plan: 'Starter', feature: 'stock_transfers' })]
    });
    const bisnis = fakeApp({ billingResult: { available: true, subscription: { ...SUB, plan_name: 'Bisnis' }, entitlements: BISNIS } });
    await expect(createSubscriptionGuard(bisnis)(request('GET', '/api/dashboard/aging', { userId: 2, role: 'owner', companyId: 7 }))).resolves.toBeUndefined();
  });

  it('fails open: billing down, no subscription, plan without entitlements, company unknown', async () => {
    for (const billingResult of [
      { available: false },
      { available: true, subscription: null, entitlements: null },
      { available: true, subscription: SUB, entitlements: null }
    ]) {
      await expect(createSubscriptionGuard(fakeApp({ billingResult }))(request('POST', '/api/stock-transfers'))).resolves.toBeUndefined();
    }
    resolver.resolveCompanyIdForContext.mockRejectedValue(new Error('auth down'));
    const req = request('POST', '/api/stock-transfers');
    await expect(createSubscriptionGuard(fakeApp())(req)).resolves.toBeUndefined();
    expect(req.log.warn).toHaveBeenCalled();
  });
});

describe('finished trial (read-only)', () => {
  const ended = { ...SUB, status: 'trial', plan_name: 'Cabang', trial_ends_on: '2027-01-05', trial_days_left: 0, access: 'read_only' };
  const app = (subscription, entitlements = BISNIS) => fakeApp({ billingResult: { available: true, subscription, entitlements } });

  it('refuses writes with 402, also when the plan itself has no limits', async () => {
    for (const entitlements of [BISNIS, null]) {
      await expect(createSubscriptionGuard(app(ended, entitlements))(request('POST', '/api/sales'))).rejects.toMatchObject({
        statusCode: 402,
        code: 'SUBSCRIPTION_TRIAL_EXPIRED',
        details: [{ company_id: 7, plan: 'Cabang', trial_ends_on: '2027-01-05' }]
      });
    }
  });

  it('keeps reads, exports, closing the drawer and notifications working', async () => {
    const guard = createSubscriptionGuard(app(ended));
    for (const [method, url] of [
      ['GET', '/api/sales'],
      ['GET', '/api/items/export?format=xlsx'],
      ['POST', '/api/cash-sessions/12/close'],
      ['PATCH', '/api/notifications/read-all'],
      ['PATCH', '/api/notifications/9/read'],
      ['POST', '/api/device-tokens'],
      ['DELETE', '/api/device-tokens']
    ]) {
      await expect(guard(request(method, url))).resolves.toBeUndefined();
    }
    for (const url of ['/api/cash-sessions/open', '/api/cash-sessions/12/expenses', '/api/items/import', '/api/sales/3/complete']) {
      expect(isBlockedWhenReadOnly('POST', url)).toBe(true);
    }
  });

  it.each([
    ['running trial', { ...ended, access: 'full' }],
    ['active', { ...SUB, access: 'full' }],
    ['paused', { ...SUB, status: 'paused', access: 'full' }],
    ['answer of an older billing-api, without access', SUB]
  ])('%s can write', async (_label, subscription) => {
    await expect(createSubscriptionGuard(app(subscription))(request('POST', '/api/sales'))).resolves.toBeUndefined();
  });
});

describe('enforceQuota', () => {
  it('refuses adding past the cap of the company owning the target BU', async () => {
    repository.countUsage.mockResolvedValue({ business_units: 1, warehouses: 1, users: 1, items: 499 });
    const app = fakeApp();

    await expect(enforceQuota(app, request('POST', '/api/warehouses'), 'warehouses', { buId: 9 })).rejects.toMatchObject({
      statusCode: 402,
      code: 'SUBSCRIPTION_QUOTA_EXCEEDED',
      details: [expect.objectContaining({ resource: 'warehouses', limit: 1, used: 1, adding: 1 })]
    });
    expect(resolver.resolveCompanyIdForBu).toHaveBeenCalledWith({}, CONFIG, 9);
    await expect(enforceQuota(app, request('POST', '/api/items'), 'items', { buId: 9 })).resolves.toBeUndefined();
    await expect(enforceQuota(app, request('POST', '/api/items/import'), 'items', { buId: 9, adding: 2 })).rejects.toMatchObject({
      statusCode: 402
    });
  });

  it('unlimited resource, enforcement off, or nothing enforceable: no usage query', async () => {
    const bisnis = fakeApp({ billingResult: { available: true, subscription: SUB, entitlements: BISNIS } });
    await enforceQuota(bisnis, request('POST', '/api/items'), 'items', { buId: 9, adding: 10_000 });
    await enforceQuota(fakeApp({ config: { ...CONFIG, SUBSCRIPTION_ENFORCEMENT: 'off' } }), request('POST', '/api/items'), 'items');
    await enforceQuota(fakeApp({ billingResult: { available: false } }), request('POST', '/api/items'), 'items');
    expect(repository.countUsage).not.toHaveBeenCalled();
  });
});
