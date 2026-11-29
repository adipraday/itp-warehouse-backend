import { FEATURE_KEYS } from './subscriptions.policy.js';

// Request validation only. No response schemas on purpose: fast-json-stringify would silently drop
// any nested property a response schema forgets to list (plan.limits, usage.*), and these payloads
// are small, read by our own frontend and documented in docs/subscriptions.md.

const tags = ['Subscriptions'];

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'integer', minimum: 1 } }
};

const companyParams = {
  type: 'object',
  required: ['companyId'],
  properties: { companyId: { type: 'integer', minimum: 1 } }
};

const pagination = {
  page: { type: 'integer', minimum: 1, default: 1 },
  per_page: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
};

const limit = { type: ['integer', 'null'], minimum: 0 };
const money = { type: 'number', minimum: 0 };

const planProperties = {
  code: { type: 'string', minLength: 1, maxLength: 30, pattern: '^[A-Z0-9_]+$' },
  name: { type: 'string', minLength: 1, maxLength: 100 },
  description: { type: ['string', 'null'], maxLength: 5000 },
  price_monthly: money,
  price_yearly: { type: ['number', 'null'], minimum: 0 },
  // null = unlimited
  limits: {
    type: 'object',
    additionalProperties: false,
    properties: { business_units: limit, warehouses: limit, users: limit, items: limit }
  },
  features: { type: 'array', uniqueItems: true, items: { type: 'string', enum: FEATURE_KEYS } },
  is_active: { type: 'boolean' },
  sort_order: { type: 'integer' }
};

export const listPlansSchema = {
  tags,
  summary: 'Public plan catalogue (prices, limits, features). No login needed.',
  querystring: {
    type: 'object',
    properties: { include_inactive: { type: 'boolean', default: false } }
  }
};

export const createPlanSchema = {
  tags,
  summary: 'Create a plan (super-admin)',
  body: {
    type: 'object',
    required: ['code', 'name', 'price_monthly'],
    additionalProperties: false,
    properties: planProperties
  }
};

export const updatePlanSchema = {
  tags,
  summary: 'Update a plan — price, limits, features, visibility (super-admin)',
  params: idParams,
  body: { type: 'object', minProperties: 1, additionalProperties: false, properties: planProperties }
};

export const currentSubscriptionSchema = {
  tags,
  summary: "The caller's company subscription: plan, state, period and usage vs limits"
};

export const listOwnInvoicesSchema = {
  tags,
  summary: "The caller's company subscription invoices",
  querystring: {
    type: 'object',
    properties: { ...pagination, status: { type: 'string', enum: ['PENDING', 'PAID', 'CANCELLED'] } }
  }
};

export const adminListSubscriptionsSchema = {
  tags,
  summary: 'All company subscriptions, soonest-ending first (super-admin)',
  querystring: {
    type: 'object',
    properties: {
      ...pagination,
      status: { type: 'string', enum: ['TRIAL', 'ACTIVE', 'CANCELLED'] },
      plan_id: { type: 'integer', minimum: 1 }
    }
  }
};

export const adminGetSubscriptionSchema = {
  tags,
  summary: "One company's subscription with usage (super-admin). Starts a trial if it has none.",
  params: companyParams
};

const dateTime = { type: 'string', format: 'date-time' };

export const adminSetSubscriptionSchema = {
  tags,
  summary: "Override a company's plan / status / period directly (super-admin)",
  params: companyParams,
  body: {
    type: 'object',
    minProperties: 1,
    additionalProperties: false,
    properties: {
      plan_code: { type: 'string', minLength: 1, maxLength: 30 },
      status: { type: 'string', enum: ['TRIAL', 'ACTIVE', 'CANCELLED'] },
      billing_cycle: { type: 'string', enum: ['TRIAL', 'MONTHLY', 'YEARLY'] },
      current_period_start: dateTime,
      current_period_end: dateTime,
      company_name: { type: ['string', 'null'], maxLength: 150 },
      notes: { type: ['string', 'null'], maxLength: 5000 }
    }
  }
};

export const adminListInvoicesSchema = {
  tags,
  summary: 'Subscription invoices across companies (super-admin)',
  querystring: {
    type: 'object',
    properties: {
      ...pagination,
      company_id: { type: 'integer', minimum: 1 },
      status: { type: 'string', enum: ['PENDING', 'PAID', 'CANCELLED'] }
    }
  }
};

export const adminCreateInvoiceSchema = {
  tags,
  summary: 'Bill a company for a plan and cycle; amount defaults to the plan price (super-admin)',
  params: companyParams,
  body: {
    type: 'object',
    required: ['plan_code', 'billing_cycle'],
    additionalProperties: false,
    properties: {
      plan_code: { type: 'string', minLength: 1, maxLength: 30 },
      billing_cycle: { type: 'string', enum: ['MONTHLY', 'YEARLY'] },
      // Override for a negotiated price / discount. Omit to use the plan's list price.
      amount: money,
      due_date: { type: 'string', format: 'date' },
      notes: { type: ['string', 'null'], maxLength: 5000 }
    }
  }
};

export const adminConfirmInvoiceSchema = {
  tags,
  summary: 'Payment received: mark PAID and activate / extend the subscription (super-admin)',
  params: idParams,
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      payment_reference: { type: ['string', 'null'], maxLength: 150 },
      paid_at: dateTime
    }
  }
};

export const adminCancelInvoiceSchema = {
  tags,
  summary: 'Cancel a PENDING invoice (super-admin)',
  params: idParams,
  body: {
    type: ['object', 'null'],
    additionalProperties: false,
    properties: { notes: { type: ['string', 'null'], maxLength: 5000 } }
  }
};

export const internalEntitlementsSchema = {
  tags,
  summary: "A company's plan limits and usage, for auth-backend (X-Service-Key). Used to cap users / BUs.",
  params: companyParams
};
