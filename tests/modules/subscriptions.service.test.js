import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as repository from '../../src/modules/subscriptions/subscriptions.repository.js';
import * as service from '../../src/modules/subscriptions/subscriptions.service.js';

vi.mock('../../src/modules/subscriptions/subscriptions.repository.js');
vi.mock('../../src/shared/database/transaction.js', () => ({
  withTransaction: vi.fn(async (pool, work) => work(pool))
}));
vi.mock('../../src/shared/subscriptions/company-resolver.js', () => ({
  mapUnknownBusinessUnits: vi.fn(async () => {}),
  resolveCompanyIdForContext: vi.fn(async (db, config, ctx) => ctx.companyId ?? null)
}));

const db = {};
const now = new Date('2026-11-29T00:00:00Z');

const STARTER = {
  id: 1,
  code: 'STARTER',
  name: 'Starter',
  price_monthly: '149000.00',
  price_yearly: '1490000.00',
  max_business_units: 1,
  max_warehouses: 1,
  max_users: 3,
  max_items: 500,
  features: '[]',
  is_active: 1,
  sort_order: 1
};
const BISNIS = { ...STARTER, id: 2, code: 'BISNIS', name: 'Bisnis', max_warehouses: 5, max_items: null, features: '["stock_transfers","owner_insights"]' };

function subscription(overrides = {}) {
  return {
    company_id: 7,
    plan_id: 1,
    status: 'ACTIVE',
    billing_cycle: 'MONTHLY',
    current_period_start: '2026-11-01 00:00:00.000',
    current_period_end: '2026-12-01 00:00:00.000',
    ...overrides
  };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('getOrStartSubscription', () => {
  it('returns the existing subscription untouched', async () => {
    repository.findSubscription.mockResolvedValue(subscription());
    await expect(service.getOrStartSubscription(db, 7, now)).resolves.toMatchObject({ company_id: 7 });
    expect(repository.insertSubscriptionIfMissing).not.toHaveBeenCalled();
  });

  it('starts a 14-day trial on BISNIS for a company seen for the first time', async () => {
    repository.findSubscription.mockResolvedValue(null);
    repository.findPlanByCode.mockResolvedValue(BISNIS);
    repository.insertSubscriptionIfMissing.mockImplementation(async (_db, row) => row);

    const result = await service.getOrStartSubscription(db, 7, now);

    expect(repository.findPlanByCode).toHaveBeenCalledWith(db, 'BISNIS');
    expect(result).toEqual({
      company_id: 7,
      plan_id: 2,
      status: 'TRIAL',
      billing_cycle: 'TRIAL',
      current_period_start: '2026-11-29 00:00:00.000',
      current_period_end: '2026-12-13 00:00:00.000'
    });
  });
});

describe('enforcement helpers', () => {
  const ent = (overrides = {}) => ({ companyId: 7, plan: STARTER, subscription: subscription(), state: 'ACTIVE', writable: true, ...overrides });

  it('assertWritable: 402 SUBSCRIPTION_EXPIRED / _CANCELLED when read-only', () => {
    expect(() => service.assertWritable(ent())).not.toThrow();
    expect(() => service.assertWritable(ent({ state: 'EXPIRED', writable: false }))).toThrow(
      expect.objectContaining({ statusCode: 402, code: 'SUBSCRIPTION_EXPIRED' })
    );
    expect(() => service.assertWritable(ent({ state: 'CANCELLED', writable: false }))).toThrow(
      expect.objectContaining({ statusCode: 402, code: 'SUBSCRIPTION_CANCELLED' })
    );
  });

  it('assertFeature: 402 when the plan does not include it', () => {
    expect(() => service.assertFeature(ent({ plan: BISNIS }), 'stock_transfers')).not.toThrow();
    expect(() => service.assertFeature(ent(), 'stock_transfers')).toThrow(
      expect.objectContaining({ statusCode: 402, code: 'SUBSCRIPTION_FEATURE_NOT_AVAILABLE' })
    );
  });

  it('assertQuota: allows up to the cap, refuses past it, ignores unlimited', async () => {
    repository.countUsage.mockResolvedValue({ business_units: 1, warehouses: 0, users: 2, items: 499 });
    await expect(service.assertQuota(db, ent(), 'warehouses', 1)).resolves.toBeUndefined();
    await expect(service.assertQuota(db, ent(), 'items', 1)).resolves.toBeUndefined();
    await expect(service.assertQuota(db, ent(), 'items', 2)).rejects.toMatchObject({
      statusCode: 402,
      code: 'SUBSCRIPTION_QUOTA_EXCEEDED',
      details: [expect.objectContaining({ resource: 'items', limit: 500, used: 499, adding: 2 })]
    });

    repository.countUsage.mockClear();
    await service.assertQuota(db, ent({ plan: BISNIS }), 'items', 10_000);
    expect(repository.countUsage).not.toHaveBeenCalled();
  });
});

describe('getCurrentSubscription', () => {
  it('reports plan, state and usage against limits', async () => {
    repository.findSubscription.mockResolvedValue(subscription());
    repository.findPlanById.mockResolvedValue(STARTER);
    repository.countUsage.mockResolvedValue({ business_units: 1, warehouses: 1, users: 2, items: 120 });

    const { data } = await service.getCurrentSubscription(db, {}, { userId: 1, role: 'owner', companyId: 7 }, { now });

    expect(data).toMatchObject({
      company_id: 7,
      state: 'ACTIVE',
      writable: true,
      days_remaining: 2,
      plan: { code: 'STARTER', limits: { warehouses: 1, items: 500 }, features: [] },
      usage: {
        warehouses: { used: 1, limit: 1, remaining: 0 },
        items: { used: 120, limit: 500, remaining: 380 }
      }
    });
  });

  it('400 NO_COMPANY for a caller outside any company', async () => {
    await expect(service.getCurrentSubscription(db, {}, { userId: 1, role: 'super-admin' })).rejects.toMatchObject({
      statusCode: 400,
      code: 'NO_COMPANY'
    });
  });
});

describe('invoices', () => {
  it('createInvoice snapshots the plan price for the cycle', async () => {
    repository.findPlanByCode.mockResolvedValue(STARTER);
    repository.findSubscription.mockResolvedValue(subscription());
    repository.createInvoice.mockImplementation(async (_db, row) => row);

    const { data } = await service.createInvoice(db, 7, { plan_code: 'STARTER', billing_cycle: 'YEARLY' }, 1, now);

    expect(data).toMatchObject({ company_id: 7, plan_id: 1, billing_cycle: 'YEARLY', amount: '1490000.00', created_by: 1 });
  });

  it('createInvoice accepts a negotiated amount and rejects an unknown plan', async () => {
    repository.findPlanByCode.mockResolvedValueOnce(STARTER).mockResolvedValueOnce(null);
    repository.findSubscription.mockResolvedValue(subscription());
    repository.createInvoice.mockImplementation(async (_db, row) => row);

    const { data } = await service.createInvoice(db, 7, { plan_code: 'STARTER', billing_cycle: 'MONTHLY', amount: 100000 }, 1, now);
    expect(data.amount).toBe(100000);

    await expect(service.createInvoice(db, 7, { plan_code: 'NOPE', billing_cycle: 'MONTHLY' }, 1, now)).rejects.toMatchObject({
      code: 'INVALID_PLAN'
    });
  });

  it('confirmInvoice marks it PAID and moves the company to that plan, extending a running period', async () => {
    repository.findInvoiceById.mockResolvedValue({ id: 3, invoice_number: 'SUB-1', company_id: 7, plan_id: 2, billing_cycle: 'MONTHLY', status: 'PENDING' });
    repository.findSubscription.mockResolvedValue(subscription());
    repository.markInvoicePaid.mockResolvedValue(true);

    await service.confirmInvoice(db, 3, { payment_reference: 'BCA 123' }, 1, now);

    expect(repository.markInvoicePaid).toHaveBeenCalledWith(db, 3, {
      paid_at: '2026-11-29 00:00:00.000',
      payment_reference: 'BCA 123',
      confirmed_by: 1,
      period_start: '2026-12-01 00:00:00.000',
      period_end: '2027-01-01 00:00:00.000'
    });
    expect(repository.updateSubscription).toHaveBeenCalledWith(db, 7, {
      plan_id: 2,
      status: 'ACTIVE',
      billing_cycle: 'MONTHLY',
      current_period_start: '2026-12-01 00:00:00.000',
      current_period_end: '2027-01-01 00:00:00.000',
      updated_by: 1
    });
  });

  it('confirmInvoice refuses an invoice that is not PENDING (no double extension)', async () => {
    repository.findInvoiceById.mockResolvedValue({ id: 3, invoice_number: 'SUB-1', status: 'PAID' });
    await expect(service.confirmInvoice(db, 3, {}, 1, now)).rejects.toMatchObject({ statusCode: 409, code: 'INVOICE_NOT_PENDING' });

    repository.findInvoiceById.mockResolvedValue({ id: 3, invoice_number: 'SUB-1', company_id: 7, plan_id: 2, billing_cycle: 'MONTHLY', status: 'PENDING' });
    repository.findSubscription.mockResolvedValue(subscription());
    repository.markInvoicePaid.mockResolvedValue(false); // lost a race with a concurrent confirm
    await expect(service.confirmInvoice(db, 3, {}, 1, now)).rejects.toMatchObject({ code: 'INVOICE_NOT_PENDING' });
    expect(repository.updateSubscription).not.toHaveBeenCalled();
  });
});

describe('plans', () => {
  it('createPlan maps limits to max_* columns and refuses a duplicate code', async () => {
    repository.findPlanByCode.mockResolvedValueOnce(null).mockResolvedValueOnce(STARTER);
    repository.createPlan.mockImplementation(async (_db, row) => ({ id: 9, is_active: 1, ...row }));

    const { data } = await service.createPlan(db, {
      code: 'PRO',
      name: 'Pro',
      price_monthly: 250000,
      limits: { warehouses: 3, items: null },
      features: ['stock_transfers']
    });
    expect(repository.createPlan).toHaveBeenCalledWith(db, {
      code: 'PRO',
      name: 'Pro',
      price_monthly: 250000,
      max_warehouses: 3,
      max_items: null,
      features: ['stock_transfers']
    });
    expect(data).toMatchObject({ code: 'PRO', price_monthly: '250000', limits: { warehouses: 3, items: null } });

    await expect(service.createPlan(db, { code: 'STARTER', name: 'x', price_monthly: 1 })).rejects.toMatchObject({
      code: 'PLAN_CODE_EXISTS'
    });
  });
});
