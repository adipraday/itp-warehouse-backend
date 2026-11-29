import { describe, it, expect } from 'vitest';
import {
  GRACE_DAYS,
  TRIAL_DAYS,
  daysRemaining,
  hasFeature,
  isWritableState,
  nextPaidPeriod,
  parseDbDate,
  periodEnd,
  planFeatures,
  priceFor,
  quotaLimit,
  subscriptionState,
  toDbDate
} from '../../src/modules/subscriptions/subscriptions.policy.js';

const DAY = 24 * 60 * 60 * 1000;
const at = (iso) => new Date(iso);
const sub = (overrides = {}) => ({
  status: 'ACTIVE',
  current_period_start: '2026-11-01 00:00:00.000',
  current_period_end: '2026-12-01 00:00:00.000',
  ...overrides
});

describe('subscriptions.policy dates', () => {
  it('reads DB DATETIME strings as UTC and writes them back the same way', () => {
    const date = parseDbDate('2026-12-01 05:30:00.000');
    expect(date.toISOString()).toBe('2026-12-01T05:30:00.000Z');
    expect(toDbDate(date)).toBe('2026-12-01 05:30:00.000');
  });

  it('adds calendar months, clamping to the last day of a shorter month', () => {
    expect(periodEnd(at('2026-01-31T10:00:00Z'), 'MONTHLY').toISOString()).toBe('2026-02-28T10:00:00.000Z');
    expect(periodEnd(at('2026-11-15T00:00:00Z'), 'MONTHLY').toISOString()).toBe('2026-12-15T00:00:00.000Z');
    expect(periodEnd(at('2028-02-29T00:00:00Z'), 'YEARLY').toISOString()).toBe('2029-02-28T00:00:00.000Z');
  });

  it('a trial lasts TRIAL_DAYS', () => {
    const start = at('2026-11-29T00:00:00Z');
    expect(periodEnd(start, 'TRIAL').getTime() - start.getTime()).toBe(TRIAL_DAYS * DAY);
  });
});

describe('subscriptionState', () => {
  it('is the stored status while the period runs', () => {
    expect(subscriptionState(sub(), at('2026-11-20T00:00:00Z'))).toBe('ACTIVE');
    expect(subscriptionState(sub({ status: 'TRIAL' }), at('2026-11-20T00:00:00Z'))).toBe('TRIAL');
  });

  it('is GRACE for GRACE_DAYS after the end, then EXPIRED', () => {
    const end = parseDbDate(sub().current_period_end).getTime();
    expect(subscriptionState(sub(), new Date(end + DAY))).toBe('GRACE');
    expect(subscriptionState(sub(), new Date(end + GRACE_DAYS * DAY))).toBe('GRACE');
    expect(subscriptionState(sub(), new Date(end + GRACE_DAYS * DAY + 1000))).toBe('EXPIRED');
  });

  it('CANCELLED wins regardless of the dates', () => {
    expect(subscriptionState(sub({ status: 'CANCELLED' }), at('2026-11-20T00:00:00Z'))).toBe('CANCELLED');
  });

  it('only EXPIRED and CANCELLED are read-only', () => {
    expect(['TRIAL', 'ACTIVE', 'GRACE'].every(isWritableState)).toBe(true);
    expect(isWritableState('EXPIRED')).toBe(false);
    expect(isWritableState('CANCELLED')).toBe(false);
  });

  it('counts days remaining (negative once over)', () => {
    expect(daysRemaining(sub(), at('2026-11-29T00:00:00Z'))).toBe(2);
    expect(daysRemaining(sub(), at('2026-12-03T00:00:00Z'))).toBe(-2);
  });
});

describe('nextPaidPeriod', () => {
  it('extends a running ACTIVE period from its end (paying early loses nothing)', () => {
    const { start, end } = nextPaidPeriod(sub(), 'MONTHLY', at('2026-11-25T00:00:00Z'));
    expect(start.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(end.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('starts now for a trial, an expired period or no subscription at all', () => {
    const now = at('2026-11-25T00:00:00Z');
    expect(nextPaidPeriod(sub({ status: 'TRIAL' }), 'YEARLY', now).start).toEqual(now);
    expect(nextPaidPeriod(sub(), 'MONTHLY', at('2026-12-20T00:00:00Z')).start.toISOString()).toBe('2026-12-20T00:00:00.000Z');
    expect(nextPaidPeriod(null, 'MONTHLY', now).start).toEqual(now);
  });
});

describe('plan helpers', () => {
  const plan = { features: '["stock_transfers"]', max_items: 500, max_users: null, price_monthly: '149000.00', price_yearly: null };

  it('reads features whether the driver returns JSON text or an array', () => {
    expect(planFeatures(plan)).toEqual(['stock_transfers']);
    expect(planFeatures({ features: ['owner_insights'] })).toEqual(['owner_insights']);
    expect(planFeatures({ features: 'not json' })).toEqual([]);
    expect(hasFeature(plan, 'stock_transfers')).toBe(true);
    expect(hasFeature(plan, 'integrations')).toBe(false);
  });

  it('null limit = unlimited', () => {
    expect(quotaLimit(plan, 'items')).toBe(500);
    expect(quotaLimit(plan, 'users')).toBeNull();
  });

  it('prices by cycle; a missing yearly price is null', () => {
    expect(priceFor(plan, 'MONTHLY')).toBe('149000.00');
    expect(priceFor(plan, 'YEARLY')).toBeNull();
  });
});
