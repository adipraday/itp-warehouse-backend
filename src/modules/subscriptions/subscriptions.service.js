import { BadRequestError, ConflictError, NotFoundError, PaymentRequiredError } from '../../shared/errors/app-error.js';
import { parsePagination } from '../../shared/utils/pagination.js';
import { withTransaction } from '../../shared/database/transaction.js';
import { mapUnknownBusinessUnits, resolveCompanyIdForContext } from '../../shared/subscriptions/company-resolver.js';
import * as repository from './subscriptions.repository.js';
import {
  GRACE_DAYS,
  QUOTA_RESOURCES,
  TRIAL_PLAN_CODE,
  daysRemaining,
  hasFeature,
  isWritableState,
  nextPaidPeriod,
  periodEnd,
  planFeatures,
  priceFor,
  quotaLimit,
  subscriptionState,
  toDbDate
} from './subscriptions.policy.js';

// ---------------------------------------------------------------- serialization

export function serializePlan(plan) {
  if (!plan) return null;
  const nullableInt = (value) => (value == null ? null : Number(value));
  return {
    id: plan.id,
    code: plan.code,
    name: plan.name,
    description: plan.description ?? null,
    price_monthly: String(plan.price_monthly),
    price_yearly: plan.price_yearly == null ? null : String(plan.price_yearly),
    limits: {
      business_units: nullableInt(plan.max_business_units),
      warehouses: nullableInt(plan.max_warehouses),
      users: nullableInt(plan.max_users),
      items: nullableInt(plan.max_items)
    },
    features: planFeatures(plan),
    is_active: Boolean(Number(plan.is_active)),
    sort_order: Number(plan.sort_order ?? 0)
  };
}

function serializeSubscription(subscription, plan, now) {
  const state = subscriptionState(subscription, now);
  return {
    company_id: Number(subscription.company_id),
    company_name: subscription.company_name ?? null,
    status: subscription.status,
    state,
    writable: isWritableState(state),
    billing_cycle: subscription.billing_cycle,
    current_period_start: subscription.current_period_start,
    current_period_end: subscription.current_period_end,
    days_remaining: daysRemaining(subscription, now),
    grace_days: GRACE_DAYS,
    notes: subscription.notes ?? null,
    plan: serializePlan(plan)
  };
}

function usageWithLimits(plan, usage) {
  return Object.fromEntries(
    QUOTA_RESOURCES.map((resource) => {
      const limit = quotaLimit(plan, resource);
      const used = usage[resource];
      return [resource, { used, limit, remaining: limit == null ? null : Math.max(limit - used, 0) }];
    })
  );
}

// ---------------------------------------------------------------- plans

export async function listPlans(db, { includeInactive = false } = {}) {
  const plans = await repository.listPlans(db, { includeInactive });
  return { data: plans.map(serializePlan) };
}

function planColumnsFromBody(body) {
  const row = { ...body };
  if (body.limits) {
    for (const resource of QUOTA_RESOURCES) {
      if (body.limits[resource] !== undefined) row[`max_${resource}`] = body.limits[resource];
    }
  }
  delete row.limits;
  return row;
}

export async function createPlan(db, body) {
  if (await repository.findPlanByCode(db, body.code)) {
    throw new ConflictError('PLAN_CODE_EXISTS', `Plan code "${body.code}" already exists`);
  }
  return { data: serializePlan(await repository.createPlan(db, planColumnsFromBody(body))) };
}

export async function updatePlan(db, id, body) {
  const existing = await repository.findPlanById(db, id);
  if (!existing) throw new NotFoundError(`Plan ${id} not found`);
  if (body.code && body.code !== existing.code && (await repository.findPlanByCode(db, body.code))) {
    throw new ConflictError('PLAN_CODE_EXISTS', `Plan code "${body.code}" already exists`);
  }
  return { data: serializePlan(await repository.updatePlan(db, id, planColumnsFromBody(body))) };
}

// ---------------------------------------------------------------- a company's subscription

// Every company has a subscription from the first time it is seen: a TRIAL on TRIAL_PLAN_CODE.
export async function getOrStartSubscription(db, companyId, now = new Date()) {
  const existing = await repository.findSubscription(db, companyId);
  if (existing) return existing;

  const trialPlan = await repository.findPlanByCode(db, TRIAL_PLAN_CODE);
  if (!trialPlan) {
    throw new Error(`Trial plan ${TRIAL_PLAN_CODE} is missing from subscription_plans`);
  }
  return repository.insertSubscriptionIfMissing(db, {
    company_id: companyId,
    plan_id: trialPlan.id,
    status: 'TRIAL',
    billing_cycle: 'TRIAL',
    current_period_start: toDbDate(now),
    current_period_end: toDbDate(periodEnd(now, 'TRIAL'))
  });
}

// What a company may do right now: { companyId, subscription, plan, state, writable }.
// Used by the global guard on every gated request, so it never counts usage (see withUsage).
export async function getEntitlements(db, companyId, now = new Date()) {
  const subscription = await getOrStartSubscription(db, companyId, now);
  const plan = await repository.findPlanById(db, subscription.plan_id);
  const state = subscriptionState(subscription, now);
  return { companyId, subscription, plan, state, writable: isWritableState(state) };
}

async function describeCompany(db, config, companyId, { now = new Date(), log = null } = {}) {
  const { subscription, plan } = await getEntitlements(db, companyId, now);
  if (config) await mapUnknownBusinessUnits(db, config, log);
  const usage = await repository.countUsage(db, companyId);
  return { ...serializeSubscription(subscription, plan, now), usage: usageWithLimits(plan, usage) };
}

export async function getCurrentSubscription(db, config, ctx, { now = new Date(), log = null } = {}) {
  const companyId = await resolveCompanyIdForContext(db, config, ctx);
  if (companyId == null) {
    throw new BadRequestError(
      'NO_COMPANY',
      'This account is not part of a company (super-admin uses /api/admin/subscriptions instead)'
    );
  }
  return { data: await describeCompany(db, config, companyId, { now, log }) };
}

export async function listCompanyInvoices(db, config, ctx, query) {
  const companyId = await resolveCompanyIdForContext(db, config, ctx);
  if (companyId == null) throw new BadRequestError('NO_COMPANY', 'This account is not part of a company');
  return listInvoices(db, { ...query, company_id: companyId });
}

// ---------------------------------------------------------------- enforcement helpers

const STATE_MESSAGES = {
  EXPIRED: 'Langganan sudah berakhir. Data tetap bisa dilihat, tapi perubahan baru butuh perpanjangan langganan.',
  CANCELLED: 'Langganan dibatalkan. Data tetap bisa dilihat, tapi perubahan baru butuh langganan aktif.'
};

export function assertWritable(entitlements) {
  if (entitlements.writable) return;
  throw new PaymentRequiredError(
    entitlements.state === 'CANCELLED' ? 'SUBSCRIPTION_CANCELLED' : 'SUBSCRIPTION_EXPIRED',
    STATE_MESSAGES[entitlements.state] ?? 'Subscription is not active',
    [
      {
        company_id: entitlements.companyId,
        plan: entitlements.plan?.code ?? null,
        state: entitlements.state,
        current_period_end: entitlements.subscription?.current_period_end ?? null
      }
    ]
  );
}

export function assertFeature(entitlements, feature) {
  if (hasFeature(entitlements.plan, feature)) return;
  throw new PaymentRequiredError(
    'SUBSCRIPTION_FEATURE_NOT_AVAILABLE',
    `Fitur "${feature}" tidak termasuk dalam paket ${entitlements.plan?.name ?? '-'}. Upgrade paket untuk memakainya.`,
    [{ company_id: entitlements.companyId, plan: entitlements.plan?.code ?? null, feature }]
  );
}

// Blocks ADDING `adding` more of `resource` when that would go over the plan's cap. Never blocks
// edits/deletes: a company that downgrades keeps what it already has, it just cannot add more.
export async function assertQuota(db, entitlements, resource, adding = 1) {
  const limit = quotaLimit(entitlements.plan, resource);
  if (limit == null || adding <= 0) return;
  const usage = await repository.countUsage(db, entitlements.companyId);
  if (usage[resource] + adding <= limit) return;
  throw new PaymentRequiredError(
    'SUBSCRIPTION_QUOTA_EXCEEDED',
    `Paket ${entitlements.plan.name} maksimal ${limit} ${resource} (terpakai ${usage[resource]}). Upgrade paket untuk menambah lagi.`,
    [{ company_id: entitlements.companyId, plan: entitlements.plan.code, resource, limit, used: usage[resource], adding }]
  );
}

// ---------------------------------------------------------------- super-admin

export async function listSubscriptions(db, query, now = new Date()) {
  const { page, per_page, offset } = parsePagination(query);
  const filter = { status: query.status ?? null, planId: query.plan_id ?? null };
  const [rows, total, plans] = await Promise.all([
    repository.listSubscriptions(db, { ...filter, limit: per_page, offset }),
    repository.countSubscriptions(db, filter),
    repository.listPlans(db, { includeInactive: true })
  ]);
  const planById = new Map(plans.map((plan) => [plan.id, plan]));
  return {
    data: rows.map((row) => serializeSubscription(row, planById.get(row.plan_id), now)),
    meta: { page, per_page, total }
  };
}

export async function getCompanySubscription(db, config, companyId, { now = new Date(), log = null } = {}) {
  return { data: await describeCompany(db, config, companyId, { now, log }) };
}

async function planByCodeOrThrow(db, code) {
  const plan = await repository.findPlanByCode(db, code);
  if (!plan) throw new BadRequestError('INVALID_PLAN', `Plan "${code}" does not exist`);
  return plan;
}

// Manual override by super-admin: change plan / status / period directly (e.g. a deal agreed
// offline, extending a trial, cancelling). Creates the row if the company has none yet.
export async function setCompanySubscription(db, config, companyId, body, userId, { now = new Date(), log = null } = {}) {
  const plan = body.plan_code ? await planByCodeOrThrow(db, body.plan_code) : null;
  const existing = await repository.findSubscription(db, companyId);

  if (!existing) {
    if (!plan) throw new BadRequestError('PLAN_REQUIRED', 'plan_code is required for a company without a subscription');
    const cycle = body.billing_cycle ?? 'MONTHLY';
    const start = body.current_period_start ? new Date(body.current_period_start) : now;
    await repository.insertSubscriptionIfMissing(db, {
      company_id: companyId,
      company_name: body.company_name,
      plan_id: plan.id,
      status: body.status ?? (cycle === 'TRIAL' ? 'TRIAL' : 'ACTIVE'),
      billing_cycle: cycle,
      current_period_start: toDbDate(start),
      current_period_end: toDbDate(body.current_period_end ? new Date(body.current_period_end) : periodEnd(start, cycle)),
      notes: body.notes,
      updated_by: userId
    });
  } else {
    await repository.updateSubscription(db, companyId, {
      company_name: body.company_name,
      plan_id: plan?.id,
      status: body.status,
      billing_cycle: body.billing_cycle,
      current_period_start: body.current_period_start ? toDbDate(new Date(body.current_period_start)) : undefined,
      current_period_end: body.current_period_end ? toDbDate(new Date(body.current_period_end)) : undefined,
      notes: body.notes,
      updated_by: userId
    });
  }
  return getCompanySubscription(db, config, companyId, { now, log });
}

export async function listInvoices(db, query) {
  const { page, per_page, offset } = parsePagination(query);
  const filter = { companyId: query.company_id ?? null, status: query.status ?? null };
  const [data, total] = await Promise.all([
    repository.listInvoices(db, { ...filter, limit: per_page, offset }),
    repository.countInvoices(db, filter)
  ]);
  return { data, meta: { page, per_page, total } };
}

export async function createInvoice(db, companyId, body, userId, now = new Date()) {
  const plan = await planByCodeOrThrow(db, body.plan_code);
  const amount = body.amount ?? priceFor(plan, body.billing_cycle);
  if (amount == null) {
    throw new BadRequestError('PRICE_NOT_AVAILABLE', `Plan ${plan.code} has no ${body.billing_cycle.toLowerCase()} price`);
  }
  // Make sure the company has a subscription row to extend once this is paid.
  await getOrStartSubscription(db, companyId, now);
  const invoice = await repository.createInvoice(db, {
    company_id: companyId,
    plan_id: plan.id,
    billing_cycle: body.billing_cycle,
    amount,
    due_date: body.due_date,
    notes: body.notes,
    created_by: userId
  });
  return { data: invoice };
}

// Payment arrived: mark the invoice PAID and (in the same transaction) switch the company to the
// invoice's plan as ACTIVE for one more cycle — see nextPaidPeriod() for where the period starts.
export async function confirmInvoice(pool, id, body, userId, now = new Date()) {
  return withTransaction(pool, async (connection) => {
    const invoice = await repository.findInvoiceById(connection, id);
    if (!invoice) throw new NotFoundError(`Subscription invoice ${id} not found`);
    if (invoice.status !== 'PENDING') {
      throw new ConflictError('INVOICE_NOT_PENDING', `Invoice ${invoice.invoice_number} is already ${invoice.status}`);
    }

    const subscription = await getOrStartSubscription(connection, invoice.company_id, now);
    const { start, end } = nextPaidPeriod(subscription, invoice.billing_cycle, now);

    const updated = await repository.markInvoicePaid(connection, id, {
      paid_at: toDbDate(body.paid_at ? new Date(body.paid_at) : now),
      payment_reference: body.payment_reference,
      confirmed_by: userId,
      period_start: toDbDate(start),
      period_end: toDbDate(end)
    });
    if (!updated) throw new ConflictError('INVOICE_NOT_PENDING', `Invoice ${invoice.invoice_number} is no longer PENDING`);

    await repository.updateSubscription(connection, invoice.company_id, {
      plan_id: invoice.plan_id,
      status: 'ACTIVE',
      billing_cycle: invoice.billing_cycle,
      current_period_start: toDbDate(start),
      current_period_end: toDbDate(end),
      updated_by: userId
    });

    return { data: await repository.findInvoiceById(connection, id) };
  });
}

export async function cancelInvoice(db, id, body = {}) {
  const invoice = await repository.findInvoiceById(db, id);
  if (!invoice) throw new NotFoundError(`Subscription invoice ${id} not found`);
  if (!(await repository.markInvoiceCancelled(db, id, body.notes ?? null))) {
    throw new ConflictError('INVOICE_NOT_PENDING', `Invoice ${invoice.invoice_number} is already ${invoice.status}`);
  }
  return { data: await repository.findInvoiceById(db, id) };
}
