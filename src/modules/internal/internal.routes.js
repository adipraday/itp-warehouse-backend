import { timingSafeEqual } from 'node:crypto';
import { AppError } from '../../shared/errors/app-error.js';
import { getCompanyUsage } from '../subscriptions/subscriptions.service.js';

// /internal: read-only answers for the platform's own services, no user token. billing-api sends the key
// both services already share (our BILLING_SERVICE_KEY = its INTERNAL_SERVICE_KEY). An empty key refuses
// everyone.

function keyMatches(expected, given) {
  if (!expected || typeof given !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

const usageSchema = {
  tags: ['Internal'],
  querystring: { type: 'object', required: ['company_id'], properties: { company_id: { type: 'integer', minimum: 1 } } }
};

export async function internalRoutes(app) {
  app.addHook('onRequest', async (request) => {
    if (!keyMatches(app.config.BILLING_SERVICE_KEY, request.headers['x-service-key'])) {
      throw new AppError(401, 'UNAUTHORIZED', 'A valid X-Service-Key is required');
    }
  });

  app.get('/usage', { schema: usageSchema }, async (request) =>
    getCompanyUsage(app.db, app.config, request.query.company_id, { log: request.log })
  );
}
