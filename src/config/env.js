import fastifyEnv from '@fastify/env';

const schema = {
  type: 'object',
  required: ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'],
  properties: {
    NODE_ENV: { type: 'string', default: 'development' },
    HOST: { type: 'string', default: '0.0.0.0' },
    PORT: { type: 'integer', default: 3000 },
    DB_HOST: { type: 'string' },
    DB_PORT: { type: 'integer', default: 3306 },
    DB_NAME: { type: 'string' },
    DB_USER: { type: 'string' },
    DB_PASSWORD: { type: 'string' },
    DB_CONNECTION_LIMIT: { type: 'integer', default: 10 },
    LOG_LEVEL: { type: 'string', default: 'info' },
    CORS_ORIGIN: { type: 'string', default: 'http://localhost:5173' },
    IDEMPOTENCY_TTL_HOURS: { type: 'integer', default: 24 },
    AUTH_JWKS_URL: { type: 'string', default: 'http://localhost:5020/.well-known/jwks.json' },
    AUTH_JWT_ISSUER: { type: 'string', default: 'https://auth.local/' },
    AUTH_JWT_AUDIENCE: { type: 'string', default: 'warehouse-system-api' },
    AUTH_MODE: { type: 'string', default: 'jwt' },
    // Base URL for REST calls to the auth-backend (not just JWKS) — used to resolve/validate
    // business_units by id or code via the trusted service-to-service channel. See
    // src/shared/auth/business-units-client.js.
    AUTH_API_URL: { type: 'string', default: 'http://localhost:5020' },
    // Must match the auth-backend's own SERVICE_API_KEY — sent as `X-Service-Key`.
    SERVICE_API_KEY: { type: 'string', default: 'dev-service-key-local' },
    // Firebase Admin SDK service account (push notifications) — bind-mounted
    // from the host in production, same pattern as skinet-auth-api's
    // keys/jwt-private.pem. Missing/unreadable is tolerated at boot (push
    // sending just becomes a no-op, logged once) so local dev without a
    // service account file still runs.
    FIREBASE_SERVICE_ACCOUNT_PATH: { type: 'string', default: './keys/firebase-service-account.json' },
    // Owner daily digest (2026-10-12): every morning each owner gets an inbox row + push that
    // summarises yesterday (WIB). OWNER_DIGEST_ENABLED=false switches the scheduler off entirely;
    // OWNER_DIGEST_HOUR (0-23, WIB) is the earliest hour it will send.
    OWNER_DIGEST_ENABLED: { type: 'boolean', default: true },
    OWNER_DIGEST_HOUR: { type: 'integer', default: 7, minimum: 0, maximum: 23 },
    // Cloudflare R2 (S3-compatible) bucket for uploaded documents — supplier invoice PDFs. All four
    // credentials must be set to enable uploads; otherwise the upload/download endpoints answer 503.
    // R2_ENDPOINT is optional (defaults to https://<account>.r2.cloudflarestorage.com).
    R2_ACCOUNT_ID: { type: 'string', default: '' },
    R2_ACCESS_KEY_ID: { type: 'string', default: '' },
    R2_SECRET_ACCESS_KEY: { type: 'string', default: '' },
    R2_BUCKET: { type: 'string', default: '' },
    R2_ENDPOINT: { type: 'string', default: '' },
    // Paket langganan: plans, prices and subscriptions live in billing-api (admin center). Each billing
    // plan for service `warehouse` carries entitlements (limits + features) that this service reads from
    // GET <BILLING_API_URL>/internal/entitlements with X-Service-Key = BILLING_SERVICE_KEY (billing's
    // INTERNAL_SERVICE_KEY). Prod: https://api-billing.itpintar.co.id. Empty = no plan limits.
    BILLING_API_URL: { type: 'string', default: '' },
    BILLING_SERVICE_KEY: { type: 'string', default: '' },
    // Lets a trial customer pick a plan from the Paket page (billing's CUSTOMER_SERVICE_KEY; it can issue
    // invoices, so it is not the read-only key above). Empty = plans are shown without a choice.
    BILLING_CUSTOMER_KEY: { type: 'string', default: '' },
    // 'on' makes plan limits actually apply (402 for a feature outside the plan or a full quota).
    // Default 'off': set entitlements on the warehouse plans in the console first, then switch on.
    SUBSCRIPTION_ENFORCEMENT: { type: 'string', enum: ['on', 'off'], default: 'off' }
  }
};

export async function registerEnv(app) {
  await app.register(fastifyEnv, { schema, dotenv: true });
}
