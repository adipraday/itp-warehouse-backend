import { requireAuth } from '../../shared/auth/authorize.js';
import * as service from './subscriptions.service.js';

const currentSubscriptionSchema = {
  tags: ['Subscriptions'],
  summary: "The caller's company: billing plan, its limits and features, and current usage"
  // No response schema on purpose: fast-json-stringify would drop nested properties a schema forgets.
};

// /api/subscription — read-only view for the Paket page (owner, admin-bu, any staff role). Changing a
// plan, invoices and payments are done in billing (admin console / billing portal), not here.
export async function subscriptionRoutes(app) {
  app.get('/', { onRequest: requireAuth, schema: currentSubscriptionSchema }, async (request) => {
    return service.getCurrentSubscription(app.db, app.config, app.billing, request.userContext, { log: request.log });
  });
}
