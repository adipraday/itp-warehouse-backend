import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { internalRoutes } from '../../src/modules/internal/internal.routes.js';
import * as repository from '../../src/modules/subscriptions/subscriptions.repository.js';
import { isBlockedWhenReadOnly } from '../../src/shared/subscriptions/subscription-guard.js';

vi.mock('../../src/modules/subscriptions/subscriptions.repository.js');
vi.mock('../../src/shared/subscriptions/company-resolver.js', () => ({ mapUnknownBusinessUnits: vi.fn(async () => {}), resolveCompanyIdForContext: vi.fn() }));

let app;
afterEach(() => app.close());
async function build(key) {
  app = Fastify();
  app.decorate('config', { BILLING_SERVICE_KEY: key });
  app.decorate('db', {});
  await app.register(internalRoutes, { prefix: '/internal' });
}
const get = (headers) => app.inject({ url: '/internal/usage?company_id=7', headers });

describe('GET /internal/usage', () => {
  it('answers only the right service key, and nobody when no key is set', async () => {
    repository.countUsage.mockResolvedValue({ warehouses: 2 });
    await build('secret');
    expect((await get({ 'x-service-key': 'secret' })).json()).toEqual({ data: { warehouses: 2 } });
    expect((await get({ 'x-service-key': 'secreT' })).statusCode).toBe(401);
    expect((await get({})).statusCode).toBe(401);
    await app.close();
    await build('');
    expect((await get({ 'x-service-key': '' })).statusCode).toBe(401);
  });
});

it('a customer whose trial ended can still pick a plan', async () => {
  await build('x');
  expect(isBlockedWhenReadOnly('POST', '/api/subscription/plan')).toBe(false);
  expect(isBlockedWhenReadOnly('POST', '/api/subscription/other')).toBe(true);
});
