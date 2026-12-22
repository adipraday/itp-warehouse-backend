import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as repository from '../../src/modules/subscriptions/subscriptions.repository.js';
import * as service from '../../src/modules/subscriptions/subscriptions.service.js';
import { normalizeEntitlements } from '../../src/shared/subscriptions/entitlements.js';

vi.mock('../../src/modules/subscriptions/subscriptions.repository.js');
vi.mock('../../src/shared/subscriptions/company-resolver.js', () => ({
  mapUnknownBusinessUnits: vi.fn(async () => {}),
  resolveCompanyIdForContext: vi.fn(async (db, config, ctx) => ctx.companyId ?? null)
}));

const SUB = { id: 4, status: 'active', plan_id: 2, plan_name: 'Starter', started_on: '2026-11-01', ended_on: null };
const STARTER = { max_warehouses: 1, max_items: 500, max_users: 3, max_business_units: 1, features: [] };
const billingWith = (result) => ({ getCompanyEntitlements: vi.fn(async () => result) });

beforeEach(() => vi.resetAllMocks());

describe('normalizeEntitlements', () => {
  it('reads limits (null/missing/invalid = unlimited) and keeps only known features', () => {
    expect(normalizeEntitlements({ max_warehouses: 5, max_items: null, max_users: '15', max_business_units: -1, features: ['owner_insights', 'nope'] })).toEqual({
      limited: true,
      limits: { warehouses: 5, items: null, users: 15, business_units: null },
      features: ['owner_insights']
    });
  });

  it('a plan without entitlements limits nothing', () => {
    expect(normalizeEntitlements(null)).toEqual({
      limited: false,
      limits: { warehouses: null, items: null, users: null, business_units: null },
      features: ['stock_transfers', 'owner_insights', 'integrations']
    });
  });
});

describe('getEntitlements', () => {
  it('is enforceable only with billing reachable, a live subscription and a plan with entitlements', async () => {
    expect((await service.getEntitlements(billingWith({ available: true, subscription: SUB, entitlements: STARTER }), 7)).enforceable).toBe(true);
    expect((await service.getEntitlements(billingWith({ available: false }), 7)).enforceable).toBe(false);
    expect((await service.getEntitlements(billingWith({ available: true, subscription: null, entitlements: null }), 7)).enforceable).toBe(false);
    expect((await service.getEntitlements(billingWith({ available: true, subscription: SUB, entitlements: null }), 7)).enforceable).toBe(false);
  });
});

describe('getCurrentSubscription', () => {
  it('reports the billing plan, its features and usage against limits', async () => {
    repository.countUsage.mockResolvedValue({ business_units: 1, warehouses: 1, users: 2, items: 120 });
    const billing = billingWith({ available: true, subscription: SUB, entitlements: STARTER });

    const { data } = await service.getCurrentSubscription({}, {}, billing, { userId: 1, role: 'owner', companyId: 7 });

    expect(billing.getCompanyEntitlements).toHaveBeenCalledWith(7, null);
    expect(data).toEqual({
      company_id: 7,
      billing_available: true,
      subscription: SUB,
      limited: true,
      features: [],
      usage: {
        business_units: { used: 1, limit: 1, remaining: 0 },
        warehouses: { used: 1, limit: 1, remaining: 0 },
        users: { used: 2, limit: 3, remaining: 1 },
        items: { used: 120, limit: 500, remaining: 380 }
      }
    });
  });

  it('without a subscription: no limits, usage still shown', async () => {
    repository.countUsage.mockResolvedValue({ business_units: 1, warehouses: 2, users: 2, items: 10 });
    const { data } = await service.getCurrentSubscription({}, {}, billingWith({ available: true, subscription: null, entitlements: null }), {
      userId: 1,
      role: 'owner',
      companyId: 7
    });
    expect(data).toMatchObject({ subscription: null, limited: false, usage: { warehouses: { used: 2, limit: null, remaining: null } } });
  });

  it('400 NO_COMPANY for a caller outside any company', async () => {
    await expect(service.getCurrentSubscription({}, {}, billingWith({ available: false }), { userId: 1, role: 'super-admin' })).rejects.toMatchObject({
      statusCode: 400,
      code: 'NO_COMPANY'
    });
  });
});

describe('picking a plan', () => {
  const CABANG = { ...STARTER, max_warehouses: 3, max_users: 10 };
  const plans = [{ id: 1, name: 'Starter', entitlements: STARTER }, { id: 2, name: 'Cabang', entitlements: CABANG }];
  const ctx = { userId: 1, role: 'admin-bu', companyId: 7 };
  const billing = () => ({
    getCustomerBilling: vi.fn(async () => ({ can_choose: true, plans, invoice: null })),
    choosePlan: vi.fn(async () => ({ can_choose: true, plans, invoice: { number: 'INV/1' } }))
  });
  beforeEach(() => repository.countUsage.mockResolvedValue({ business_units: 1, warehouses: 3, users: 2, items: 10 }));

  it('says which limits each plan is too small for', async () => {
    const { data } = await service.getPlanChoice({}, {}, billing(), ctx);
    expect(data.plans.map((p) => p.over_limits)).toEqual([[{ resource: 'warehouses', limit: 1, used: 3 }], []]);
  });

  it('refuses a plan that is too small, without asking billing for an invoice', async () => {
    const client = billing();
    await expect(service.choosePlan({}, {}, client, ctx, 1)).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_TOO_SMALL' });
    expect(client.choosePlan).not.toHaveBeenCalled();
    expect((await service.choosePlan({}, {}, client, ctx, 2)).data.invoice.number).toBe('INV/1');
    expect(client.choosePlan).toHaveBeenCalledWith(7, 2);
  });

  it('is empty, not an error, where billing is not configured; choosing says so', async () => {
    const off = { getCustomerBilling: async () => null };
    expect(await service.getPlanChoice({}, {}, off, ctx)).toEqual({ data: null });
    await expect(service.choosePlan({}, {}, off, ctx, 1)).rejects.toMatchObject({ statusCode: 503 });
  });
});
