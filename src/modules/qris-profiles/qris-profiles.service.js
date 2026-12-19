import { AppError, BadRequestError, NotFoundError } from '../../shared/errors/app-error.js';
import * as repository from './qris-profiles.repository.js';
import * as warehousesRepository from '../warehouses/warehouses.repository.js';
import { parseQris } from './qris-emv.js';

// QRIS Fase 1 (docs/desain-qris.md §4). Scoping is done here rather than by buScope(), because a
// BU default profile has no warehouse to scope by.

function forbidden(message) {
  return new AppError(403, 'FORBIDDEN', message);
}

// ctx without a userId = lenient hybrid/header mode with no identity: nothing to scope (same as buScope).
function scoped(ctx) {
  return Boolean(ctx?.userId);
}

function assertBu(ctx, buId) {
  if (scoped(ctx) && ctx.buIds != null && !ctx.buIds.map(Number).includes(Number(buId))) {
    throw forbidden(`business unit ${buId} is outside your business unit`);
  }
}

// write: a BU default is admin-bu's alone; an admin-warehouse may only set its own warehouse.
function assertWarehouse(ctx, warehouseId, { write }) {
  const assigned = scoped(ctx) ? ctx.assignedWarehouseIds ?? null : null;
  if (assigned == null) return;
  if (warehouseId == null) {
    if (write) throw forbidden('Only a business-unit admin may set the business unit\'s default QRIS');
    return;
  }
  if (!assigned.map(Number).includes(Number(warehouseId))) {
    throw forbidden(`warehouse ${warehouseId} is not assigned to you`);
  }
}

async function loadWarehouse(db, warehouseId) {
  const warehouse = await warehousesRepository.findById(db, warehouseId);
  if (!warehouse) throw new NotFoundError(`Warehouse ${warehouseId} not found`);
  return warehouse;
}

export async function listProfiles(db, query, ctx) {
  const data = await repository.findAll(db, {
    buIds: scoped(ctx) ? ctx.buIds ?? null : null,
    assignedWarehouseIds: scoped(ctx) ? ctx.assignedWarehouseIds ?? null : null,
    buId: query.bu_id ?? null
  });
  return { data };
}

// Reads the QR without saving it, so the apps can show "is this your store?" before saving.
export function previewQris(body) {
  const parsed = parseQris(body.qr_string);
  return {
    data: { merchant_name: parsed.merchantName, merchant_city: parsed.merchantCity, nmid: parsed.nmid }
  };
}

export async function upsertProfile(db, body, ctx) {
  const warehouseId = body.warehouse_id ?? null;
  let buId;
  if (warehouseId != null) {
    buId = Number((await loadWarehouse(db, warehouseId)).bu_id);
  } else if (!scoped(ctx) || ctx.buIds == null) {
    if (body.bu_id == null) throw new BadRequestError('BU_ID_REQUIRED', 'bu_id is required for a business-unit default');
    buId = Number(body.bu_id);
  } else {
    buId = Number(body.bu_id ?? ctx.buId);
  }
  assertBu(ctx, buId);
  assertWarehouse(ctx, warehouseId, { write: true });

  const parsed = parseQris(body.qr_string);
  const data = await repository.upsert(
    db,
    { buId, warehouseId, ...parsed, active: body.active ?? true },
    scoped(ctx) ? ctx.userId : null
  );
  return { data };
}

export async function deleteProfile(db, id, ctx) {
  const profile = await repository.findById(db, id);
  if (!profile) throw new NotFoundError(`QRIS profile ${id} not found`);
  assertBu(ctx, profile.bu_id);
  assertWarehouse(ctx, profile.warehouse_id, { write: true });
  await repository.remove(db, id);
  return { data: { id: Number(id) } };
}

// The QR the register shows for this warehouse, or null when the store has none (then the
// register records QRIS by hand, exactly as before).
export async function getForWarehouse(db, warehouseId, ctx) {
  const warehouse = await loadWarehouse(db, warehouseId);
  assertBu(ctx, warehouse.bu_id);
  assertWarehouse(ctx, warehouseId, { write: false });
  const data = await repository.findActiveForWarehouse(db, warehouse.bu_id, warehouseId);
  return { data };
}
