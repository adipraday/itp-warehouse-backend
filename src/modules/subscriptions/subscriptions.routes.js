import { timingSafeEqual } from 'node:crypto';
import { authorize, requireAuth } from '../../shared/auth/authorize.js';
import * as service from './subscriptions.service.js';
import {
  listPlansSchema,
  createPlanSchema,
  updatePlanSchema,
  currentSubscriptionSchema,
  listOwnInvoicesSchema,
  adminListSubscriptionsSchema,
  adminGetSubscriptionSchema,
  adminSetSubscriptionSchema,
  adminListInvoicesSchema,
  adminCreateInvoiceSchema,
  adminConfirmInvoiceSchema,
  adminCancelInvoiceSchema,
  internalEntitlementsSchema
} from './subscriptions.schema.js';

const superAdmin = { onRequest: authorize('super-admin') };

// /api/subscription-plans — the catalogue. GET is public (landing page / pricing page / sign-up),
// see PUBLIC_PATHS in shared/auth/user-context.js; changing plans is super-admin only.
export async function subscriptionPlansRoutes(app) {
  app.get('/', { schema: listPlansSchema }, async (request) => {
    const includeInactive = request.query.include_inactive && request.userContext?.role === 'super-admin';
    return service.listPlans(app.db, { includeInactive });
  });

  app.post('/', { ...superAdmin, schema: createPlanSchema }, async (request, reply) => {
    reply.status(201);
    return service.createPlan(app.db, request.body);
  });

  app.put('/:id', { ...superAdmin, schema: updatePlanSchema }, async (request) => {
    return service.updatePlan(app.db, request.params.id, request.body);
  });
}

// /api/subscription — the caller's own company (owner, admin-bu, any staff role).
export async function subscriptionRoutes(app) {
  app.get('/', { onRequest: requireAuth, schema: currentSubscriptionSchema }, async (request) => {
    return service.getCurrentSubscription(app.db, app.config, request.userContext, { log: request.log });
  });

  app.get('/invoices', { onRequest: requireAuth, schema: listOwnInvoicesSchema }, async (request) => {
    return service.listCompanyInvoices(app.db, app.config, request.userContext, request.query);
  });
}

// /api/admin — billing back-office, super-admin only. Payments are confirmed by hand for now.
export async function subscriptionAdminRoutes(app) {
  app.get('/subscriptions', { ...superAdmin, schema: adminListSubscriptionsSchema }, async (request) => {
    return service.listSubscriptions(app.db, request.query);
  });

  app.get('/subscriptions/:companyId', { ...superAdmin, schema: adminGetSubscriptionSchema }, async (request) => {
    return service.getCompanySubscription(app.db, app.config, request.params.companyId, { log: request.log });
  });

  app.put('/subscriptions/:companyId', { ...superAdmin, schema: adminSetSubscriptionSchema }, async (request) => {
    return service.setCompanySubscription(
      app.db,
      app.config,
      request.params.companyId,
      request.body,
      request.userContext.userId,
      { log: request.log }
    );
  });

  app.post('/subscriptions/:companyId/invoices', { ...superAdmin, schema: adminCreateInvoiceSchema }, async (request, reply) => {
    reply.status(201);
    return service.createInvoice(app.db, request.params.companyId, request.body, request.userContext.userId);
  });

  app.get('/subscription-invoices', { ...superAdmin, schema: adminListInvoicesSchema }, async (request) => {
    return service.listInvoices(app.db, request.query);
  });

  app.post('/subscription-invoices/:id/confirm', { ...superAdmin, schema: adminConfirmInvoiceSchema }, async (request) => {
    return service.confirmInvoice(app.db, request.params.id, request.body ?? {}, request.userContext.userId);
  });

  app.post('/subscription-invoices/:id/cancel', { ...superAdmin, schema: adminCancelInvoiceSchema }, async (request) => {
    return service.cancelInvoice(app.db, request.params.id, request.body ?? {});
  });
}

function serviceKeyMatches(expected, given) {
  if (!expected || typeof given !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

// /api/internal — called by auth-backend over the shared X-Service-Key (same secret the warehouse
// side already sends the other way, see business-units-client.js). No user token: listed in
// PUBLIC_PATHS, the key check below is the whole authentication.
export async function internalRoutes(app) {
  app.addHook('onRequest', async (request) => {
    if (!serviceKeyMatches(app.config.SERVICE_API_KEY, request.headers['x-service-key'])) {
      const error = new Error('A valid X-Service-Key is required');
      error.statusCode = 401;
      error.code = 'UNAUTHORIZED';
      throw error;
    }
  });

  // users / business_units can only be capped where they are created — in auth-backend. It asks
  // here before creating one: allowed when limit is null or used < limit, and state is writable.
  app.get('/companies/:companyId/entitlements', { schema: internalEntitlementsSchema }, async (request) => {
    return service.getCompanySubscription(app.db, app.config, request.params.companyId, { log: request.log });
  });
}
