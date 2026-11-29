import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import * as resolver from '../../src/shared/subscriptions/company-resolver.js';
import * as service from '../../src/modules/subscriptions/subscriptions.service.js';
import { createSubscriptionGuard, enforceQuota, requirementsFor } from '../../src/shared/subscriptions/subscription-guard.js';
import { internalRoutes } from '../../src/modules/subscriptions/subscriptions.routes.js';
import { errorHandler } from '../../src/plugins/error-handler.js';

vi.mock('../../src/shared/subscriptions/company-resolver.js');
vi.mock('../../src/modules/subscriptions/subscriptions.service.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getEntitlements: vi.fn(), getCompanySubscription: vi.fn() };
});

const STARTER = { code: 'STARTER', name: 'Starter', features: '[]', max_warehouses: 1, max_items: 500 };
const BISNIS = { code: 'BISNIS', name: 'Bisnis', features: '["stock_transfers","owner_insights"]', max_warehouses: 5 };
const entitlements = (plan, state = 'ACTIVE') => ({
  companyId: 7,
  plan,
  subscription: { current_period_end: '2026-12-01 00:00:00.000' },
  state,
  writable: state !== 'EXPIRED' && state !== 'CANCELLED'
});

function fakeApp(enforcement = 'on') {
  return { db: {}, config: { SUBSCRIPTION_ENFORCEMENT: enforcement } };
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

describe('requirementsFor', () => {
  it('plain reads need nothing (no DB hit on the hot path)', () => {
    expect(requirementsFor('GET', '/api/stocks?page=2', 'admin-bu')).toBeNull();
    expect(requirementsFor('GET', '/api/stock-transfers', 'admin-bu')).toBeNull(); // history stays readable
    expect(requirementsFor('GET', '/health', 'admin-bu')).toBeNull();
  });

  it('writes need a writable subscription; feature routes add their feature', () => {
    expect(requirementsFor('POST', '/api/sales', 'kasir-sales')).toEqual({ write: true, features: [] });
    expect(requirementsFor('POST', '/api/stock-transfers/4/approve', 'admin-bu')).toEqual({ write: true, features: ['stock_transfers'] });
    expect(requirementsFor('GET', '/api/dashboard/branches?from=2026-11-01', 'owner')).toEqual({ write: false, features: ['owner_insights'] });
    expect(requirementsFor('GET', '/api/dashboard/summary', 'owner')).toBeNull();
  });

  it('every request of an API-key identity needs the integrations feature', () => {
    expect(requirementsFor('GET', '/api/stocks', 'integration-readonly')).toEqual({ write: false, features: ['integrations'] });
    expect(requirementsFor('POST', '/api/item-requests', 'integration-requester')).toEqual({ write: true, features: ['integrations'] });
  });

  it('subscription management, notifications and device tokens are never gated', () => {
    for (const url of ['/api/subscription', '/api/subscription/invoices', '/api/subscription-plans', '/api/admin/subscriptions/7', '/api/notifications/3/read', '/api/device-tokens']) {
      expect(requirementsFor('POST', url, 'admin-bu'), url).toBeNull();
    }
  });
});

describe('subscription guard hook', () => {
  it('does nothing while SUBSCRIPTION_ENFORCEMENT is off', async () => {
    await createSubscriptionGuard(fakeApp('off'))(request('POST', '/api/sales'));
    expect(resolver.resolveCompanyIdForContext).not.toHaveBeenCalled();
  });

  it('never limits super-admin', async () => {
    await createSubscriptionGuard(fakeApp())(request('POST', '/api/sales', { userId: 1, role: 'super-admin', buIds: null }));
    expect(service.getEntitlements).not.toHaveBeenCalled();
  });

  it('expired subscription: writes are 402, reads still work', async () => {
    service.getEntitlements.mockResolvedValue(entitlements(BISNIS, 'EXPIRED'));
    const guard = createSubscriptionGuard(fakeApp());

    await expect(guard(request('POST', '/api/sales'))).rejects.toMatchObject({ statusCode: 402, code: 'SUBSCRIPTION_EXPIRED' });
    await expect(guard(request('GET', '/api/sales'))).resolves.toBeUndefined();
  });

  it('grace period still allows writes', async () => {
    service.getEntitlements.mockResolvedValue(entitlements(BISNIS, 'GRACE'));
    await expect(createSubscriptionGuard(fakeApp())(request('POST', '/api/sales'))).resolves.toBeUndefined();
  });

  it('feature outside the plan is 402', async () => {
    service.getEntitlements.mockResolvedValue(entitlements(STARTER));
    const guard = createSubscriptionGuard(fakeApp());

    await expect(guard(request('POST', '/api/stock-transfers'))).rejects.toMatchObject({
      statusCode: 402,
      code: 'SUBSCRIPTION_FEATURE_NOT_AVAILABLE'
    });
    await expect(guard(request('GET', '/api/dashboard/aging', { userId: 2, role: 'owner', companyId: 7 }))).rejects.toMatchObject({
      statusCode: 402
    });
  });

  it('fails open when the company cannot be resolved (auth-backend down)', async () => {
    resolver.resolveCompanyIdForContext.mockRejectedValue(new Error('auth down'));
    const req = request('POST', '/api/sales');
    await expect(createSubscriptionGuard(fakeApp())(req)).resolves.toBeUndefined();
    expect(req.log.warn).toHaveBeenCalled();
  });
});

describe('enforceQuota', () => {
  it('counts against the company of the target BU', async () => {
    service.getEntitlements.mockResolvedValue(entitlements(STARTER));
    const countUsage = vi.spyOn(await import('../../src/modules/subscriptions/subscriptions.repository.js'), 'countUsage');
    countUsage.mockResolvedValue({ business_units: 1, warehouses: 1, users: 1, items: 10 });

    await expect(enforceQuota(fakeApp(), request('POST', '/api/warehouses'), 'warehouses', { buId: 9 })).rejects.toMatchObject({
      statusCode: 402,
      code: 'SUBSCRIPTION_QUOTA_EXCEEDED'
    });
    expect(resolver.resolveCompanyIdForBu).toHaveBeenCalledWith({}, expect.anything(), 9);
    await expect(enforceQuota(fakeApp(), request('POST', '/api/items'), 'items', { buId: 9 })).resolves.toBeUndefined();
    countUsage.mockRestore();
  });

  it('is a no-op when enforcement is off', async () => {
    await enforceQuota(fakeApp('off'), request('POST', '/api/items'), 'items', { buId: 9 });
    expect(service.getEntitlements).not.toHaveBeenCalled();
  });
});

describe('internal routes (auth-backend, X-Service-Key)', () => {
  async function build() {
    const app = Fastify({ logger: false });
    app.decorate('db', {});
    app.decorate('config', { SERVICE_API_KEY: 'secret-key' });
    app.setErrorHandler(errorHandler);
    await app.register(internalRoutes, { prefix: '/api/internal' });
    return app;
  }

  it('401 without the right key', async () => {
    const app = await build();
    for (const headers of [{}, { 'x-service-key': 'wrong' }]) {
      const res = await app.inject({ method: 'GET', url: '/api/internal/companies/7/entitlements', headers });
      expect(res.statusCode).toBe(401);
    }
    expect(service.getCompanySubscription).not.toHaveBeenCalled();
  });

  it('returns the company entitlements with the right key', async () => {
    service.getCompanySubscription.mockResolvedValue({ data: { company_id: 7, state: 'ACTIVE' } });
    const app = await build();
    const res = await app.inject({
      method: 'GET',
      url: '/api/internal/companies/7/entitlements',
      headers: { 'x-service-key': 'secret-key' }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { company_id: 7, state: 'ACTIVE' } });
    expect(service.getCompanySubscription).toHaveBeenCalledWith({}, { SERVICE_API_KEY: 'secret-key' }, 7, expect.anything());
  });
});
