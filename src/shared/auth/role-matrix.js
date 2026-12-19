// Role x endpoint authorization matrix.
//
// SINGLE SOURCE OF TRUTH for "which role may perform which mutating action".
// Wired into every mutating route via `onRequest: guard(resource, action)`.
// Reads (GET) stay open to every authenticated user, EXCEPT HPP/cost data —
// see HPP_VISIBLE_ROLES below, enforced separately via authorize().
//
// Enforcement respects AUTH_MODE: when an identity is present the role is
// checked in every mode; when there is NO identity, guard() is a no-op in
// hybrid/header mode (jwt mode already rejected the request upstream in
// user-context.js). So flipping AUTH_MODE=jwt is what turns this fully on.
//
// Finalized 2026-08-28 — see docs/auth-integration-guide.md §5 for the
// reviewed/agreed version and the decisions behind it (this file is the
// source of truth for enforcement; the doc records the business rationale).

export const ROLES = [
  'super-admin',  // platform admin (auth backend) — full access here too
  'owner',        // multi-tenant (2026-09-08): view-only across every BU in one company
  'admin-bu',     // top of one business unit (can also hold grants to other BUs — see bu_ids)
  'admin-warehouse', // full operational access, but confined to one warehouse (2026-09-21) — see STAFF_ROLES
  'integration-readonly', // partner/server integration key (2026-10-30): reads one BU's business data, nothing else
  'integration-requester', // external system that files item requests (2026-10-31): item-requests only — see integrationScope()
  'staff-gudang',
  'kasir-sales',
  'purchasing',
  'finance'
];

// super-admin is allowed everywhere (short-circuited in can()).
// admin-warehouse (2026-09-21) included deliberately: it gets write+submit on
// every ALL_STAFF resource but — since approve/reject below are separate keys
// that only list 'admin-bu' — never approve/reject a stock-opname or return,
// even on its own warehouse. That's the point: a warehouse admin can create the
// paperwork but can't also be the independent check on it (segregation of
// duty), same reasoning as staff-gudang today.
//
// ONE exception (2026-10-07, requested): 'stock-transfers' approve also lists
// 'admin-warehouse', so the receiving warehouse's admin can accept an INCOMING
// transfer. This matrix only says the role may call the endpoint at all — the
// "incoming only, never your own, never one you created" rule is enforced per
// transfer in stock-transfers.service.assertMayApproveTransfer().
const ALL_STAFF = ['admin-bu', 'admin-warehouse', 'staff-gudang'];

// Narrow, deliberate exception to "reads stay open to every authenticated
// role": HPP/cost data (unit_cost, COGS, gross margin) is hidden from
// staff-gudang and kasir-sales. Wired via authorize(...HPP_VISIBLE_ROLES) as
// an onRequest guard on cost-layers, cost-summary, and dashboard/profit —
// see docs/auth-integration-guide.md §5. Decided 2026-08-28.
// `owner` added 2026-09-08 (K3, docs/auth-multitenant-coordination.md §6) —
// an owner is company-level, cross-BU margin visibility is the point of the role.
// `admin-warehouse` added 2026-09-21 — runs a single warehouse end-to-end,
// margin visibility for their own branch is the point of the role.
export const HPP_VISIBLE_ROLES = ['super-admin', 'owner', 'admin-bu', 'admin-warehouse', 'purchasing', 'finance'];

// `owner` deliberately never appears anywhere below — that's what makes it
// view-only. can() has no short-circuit for it (unlike super-admin), so every
// lookup falls through to a normal allow-list that never includes it, and every
// write/approve/submit action is denied. Do not add 'owner' here (B1,
// docs/auth-multitenant-coordination.md §6) — it belongs only in
// HPP_VISIBLE_ROLES and ROLES above.
const MATRIX = {
  warehouses: { write: ['admin-bu'] },
  // Per-warehouse staff assignment (2026-09-09) — admin-bu manages only their
  // own BU's assignments (enforced by buScope()/assertRowInScope() in the
  // routes, not here); super-admin bypasses via the can() short-circuit above.
  'user-warehouse-assignments': { write: ['admin-bu'] },
  // Item master data (2026-10-12, requested to keep it consistent): only admin-bu and purchasing may
  // add, import or edit items. admin-warehouse and the other staff roles can read and use them only.
  items: { write: ['admin-bu', 'purchasing'] },
  contacts: { write: ['admin-bu', 'admin-warehouse', 'kasir-sales', 'purchasing'] },

  inbounds: { write: [...ALL_STAFF, 'purchasing'] },
  outbounds: { write: [...ALL_STAFF, 'kasir-sales'] },

  'stock-transfers': { write: ALL_STAFF, approve: ['admin-bu', 'admin-warehouse'] },
  'stock-opnames': { write: ALL_STAFF, submit: ALL_STAFF, approve: ['admin-bu'] },
  returns: { write: [...ALL_STAFF, 'kasir-sales'], approve: ['admin-bu'], reject: ['admin-bu'] },

  sales: { write: ['admin-bu', 'admin-warehouse', 'kasir-sales'] },
  // Cash session / shift (2026-09-13) — whoever runs the register opens/closes it.
  'cash-sessions': { write: ['admin-bu', 'admin-warehouse', 'kasir-sales'] },
  // approve = accept goods into stock (2026-10-14): the destination warehouse's admin-warehouse, or
  // admin-bu. Per purchase, an admin-warehouse must be assigned to that warehouse (buScope) and may
  // not approve a purchase they created themselves (purchases.service.assertMayReceivePurchase).
  // refund = record money coming back from the supplier.
  purchases: {
    write: ['admin-bu', 'admin-warehouse', 'purchasing'],
    approve: ['admin-bu', 'admin-warehouse'],
    refund: ['admin-bu', 'admin-warehouse', 'finance']
  },
  // kasir-sales added 2026-09-13 — needed for the cash-session feature to be
  // usable at an actual register: a cashier who can create/complete a sale
  // but couldn't also record its payment made the register workflow require
  // admin-bu/finance intervention on every single transaction.
  payments: { write: ['admin-bu', 'admin-warehouse', 'finance', 'kasir-sales'] },
  // QRIS Fase 1 (2026-12-19, docs/desain-qris.md): the store's own static QRIS. admin-warehouse may set
  // only its own warehouse's; the BU-wide default is admin-bu's (qris-profiles.service).
  'qris-profiles': { write: ['admin-bu', 'admin-warehouse'] },

  // Permintaan barang ke gudang (2026-10-24, requested): a general, BU-wide request any role may file
  // (and cancel while it is still OPEN). `handle` = the warehouse side that picks it up, fulfils or
  // rejects it. Per request an admin-warehouse / staff-gudang must be assigned to the warehouse it is
  // addressed to (item-requests.service.assertMayHandle). `owner` stays view-only.
  // `integration-requester` (2026-10-31) may file and withdraw its OWN requests (write) but never
  // handle them (fulfil / reject / start) — `handle` stays warehouse-side only.
  'item-requests': {
    write: ['admin-bu', 'admin-warehouse', 'staff-gudang', 'kasir-sales', 'purchasing', 'finance', 'integration-requester'],
    handle: ['admin-bu', 'admin-warehouse', 'staff-gudang']
  },

  // Read-only resources (no mutations exist). Listed for documentation.
  stocks: {},
  'stock-mutations': {},
  'cost-layers': {},
  'cost-summary': {},
  invoices: {},
  dashboard: {},
  'activity-logs': {}
};

// Fallback for a mutation whose resource/action pair is not in MATRIX.
const DEFAULT_WRITE_ROLES = ['admin-bu'];

/**
 * @param {string} role     request.userContext.role
 * @param {string} resource  first path segment after /api, e.g. 'sales'
 * @param {string} action    'write' for POST/PUT/DELETE, or a sub-action:
 *                            'approve' / 'submit' / 'reject'
 */
export function can(role, resource, action) {
  if (role === 'super-admin') {
    return true;
  }

  const resourceRules = MATRIX[resource];

  if (!resourceRules) {
    return false; // unknown resource — deny by default
  }

  const allowed = resourceRules[action] ?? resourceRules.write ?? DEFAULT_WRITE_ROLES;
  return allowed.includes(role);
}

function forbidden(message) {
  const error = new Error(message);
  error.statusCode = 403;
  error.code = 'FORBIDDEN';
  return error;
}

// `integration-readonly` (2026-10-30) = the identity behind a partner API key (auth-backend
// docs/api-tokens.md). It is view-only exactly like `owner` — it appears in NO write/approve/
// submit list above, and not in HPP_VISIBLE_ROLES (no cost/margin data) — but unlike owner it is
// bound to ONE business unit (token bu_ids = [home BU]) and, not being in STAFF_ROLES, reads every
// warehouse of that BU without per-warehouse assignments. Do not add it to any write list.
//
// Reads are open to every role, so internal-only reads need an explicit deny. These are the
// resources it may NOT read: they expose who works here and what they did, not business data.
export const INTEGRATION_READONLY_ROLE = 'integration-readonly';
const READ_DENIED_FOR_INTEGRATION = ['activity-logs'];

/**
 * onRequest-hook for GET routes that a partner integration must not read. Mount on the route as
 *   app.get('/', { onRequest: guardRead('activity-logs') }, handler)
 * Every other role keeps today's behaviour (reads open) — only `integration-readonly` is refused.
 */
export function guardRead(resource) {
  return async function roleMatrixReadOnRequest(request) {
    const ctx = request.userContext;

    if (!ctx || !ctx.userId) {
      return;
    }

    if (ctx.role === INTEGRATION_READONLY_ROLE && READ_DENIED_FOR_INTEGRATION.includes(resource)) {
      throw forbidden(`Role "${ctx.role}" may not read ${resource}`);
    }
  };
}

// `integration-requester` (2026-10-31) = the identity behind an external system (e.g. an ERP) that
// files item requests through an auth-backend API key (docs/api-tokens.md). Least privilege, and
// unlike integration-readonly it is DENY-BY-DEFAULT: reads are open to every role, so instead of
// listing what it may not read, integrationScope() lists the only thing it may touch.
//   - /api/item-requests   file, read and withdraw its OWN requests (item-requests.service scopes
//                          list/detail to requested_by = itself; it can never `handle` — MATRIX)
//   - GET /api/warehouses  to learn a destination warehouse_id
//   - /api/me              its own access status
// Everything else under /api is 403 — stocks, items, contacts, sales, activity logs, HPP, … even
// reads. Not a STAFF_ROLE, so no per-warehouse assignment is needed. Do not widen this list lightly.
export const INTEGRATION_REQUESTER_ROLE = 'integration-requester';
const REQUESTER_ALLOWED = [
  { prefix: '/api/item-requests', methods: null },
  { prefix: '/api/warehouses', methods: ['GET'] },
  { prefix: '/api/me', methods: ['GET'] }
];

/**
 * Global onRequest hook (register AFTER registerUserContext). No-op for every other role.
 */
export async function integrationScope(request) {
  const ctx = request.userContext;

  if (!ctx || !ctx.userId || ctx.role !== INTEGRATION_REQUESTER_ROLE) {
    return;
  }

  const path = request.url.split('?')[0];

  if (!path.startsWith('/api/')) {
    return; // /health, /documentation — public paths are not ours to gate
  }

  const allowed = REQUESTER_ALLOWED.some(
    (rule) =>
      (path === rule.prefix || path.startsWith(`${rule.prefix}/`)) &&
      (rule.methods === null || rule.methods.includes(request.method))
  );

  if (!allowed) {
    throw forbidden(`Role "${ctx.role}" may not access ${request.method} ${path.split('/').slice(0, 3).join('/')}`);
  }
}

/**
 * onRequest-hook factory. Usage:
 *   app.post('/', { onRequest: guard('sales', 'write'), schema }, handler)
 *   app.post('/:id/approve', { onRequest: guard('stock-transfers', 'approve'), schema }, handler)
 */
export function guard(resource, action = 'write') {
  return async function roleMatrixOnRequest(request) {
    const ctx = request.userContext;

    // No identity: jwt mode already rejected this upstream, so we are in
    // hybrid/header mode — stay lenient during the transition.
    if (!ctx || !ctx.userId) {
      return;
    }

    if (!can(ctx.role, resource, action)) {
      throw forbidden(`Role "${ctx.role ?? 'unknown'}" may not ${action} ${resource}`);
    }
  };
}
