import { authorize, requireAuth } from '../../shared/auth/authorize.js';
import * as service from './subscriptions.service.js';

const currentSubscriptionSchema = {
  tags: ['Subscriptions'],
  summary: "The caller's company: billing plan, its limits and features, and current usage"
  // No response schema on purpose: fast-json-stringify would drop nested properties a schema forgets.
};

const choosePlanSchema = {
  tags: ['Subscriptions'],
  summary: 'Pick the plan to continue with after the trial; billing issues the invoice',
  body: { type: 'object', required: ['plan_id'], additionalProperties: false, properties: { plan_id: { type: 'integer', minimum: 1 } } }
};

// /api/subscription — the Paket page (owner, admin-bu, any staff role). A trial customer picks their first
// plan here; everything after that (changing plan, payments) is done in billing. Only admin-bu picks: owner
// is view-only everywhere (role-matrix.js), and self-service sign-ups are admin-bu.
export async function subscriptionRoutes(app) {
  app.get('/', { onRequest: requireAuth, schema: currentSubscriptionSchema }, async (request) => {
    return service.getCurrentSubscription(app.db, app.config, app.billing, request.userContext, { log: request.log });
  });

  // Holds the pay link, so not for every staff role.
  app.get('/plans', { onRequest: authorize('owner', 'admin-bu'), schema: { tags: ['Subscriptions'] } }, async (request) =>
    service.getPlanChoice(app.db, app.config, app.billing, request.userContext, { log: request.log })
  );

  app.post('/plan', { onRequest: authorize('admin-bu'), schema: choosePlanSchema }, async (request) =>
    service.choosePlan(app.db, app.config, app.billing, request.userContext, request.body.plan_id, { log: request.log })
  );
}
