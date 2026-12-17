import { NotFoundError, ConflictError, BadRequestError } from '../../shared/errors/app-error.js';
import { addQty, subQty } from '../../shared/quantity.js';
import { parsePagination } from '../../shared/utils/pagination.js';
import { withTransaction } from '../../shared/database/transaction.js';
import { withIdempotency } from '../../shared/idempotency/idempotency.guard.js';
import { stockOut, stockIn } from '../inventory/stock-movements.js';
import { resolveLineUnits, groupLinesByItem } from '../items/item-units.resolver.js';
import * as repository from './returns.repository.js';
import * as invoicesRepository from '../invoices/invoices.repository.js';
import * as inboundsRepository from '../inventory/inbounds/inbounds.repository.js';
import * as outboundsRepository from '../inventory/outbounds/outbounds.repository.js';
import { assertItemsInScope, assertContactInScope } from '../../shared/auth/master-data-scope.js';
import * as warehousesRepository from '../warehouses/warehouses.repository.js';
import { notifyStakeholders } from '../../shared/notifications/push.js';
import { checkLowStock } from '../../shared/notifications/stock-alerts.js';

// Validates the origin document and every line, then returns the details
// enriched with a backend-derived unit_cost (never a client-supplied value).
async function assertOriginAndBuildDetails(db, { type, original_invoice_id, original_inventory_transaction_id, details }) {
  const hasInvoice = Boolean(original_invoice_id);
  const hasTransaction = Boolean(original_inventory_transaction_id);

  if (hasInvoice === hasTransaction) {
    throw new BadRequestError(
      'EXACTLY_ONE_ORIGIN_REQUIRED',
      'Exactly one of original_invoice_id or original_inventory_transaction_id must be set'
    );
  }
  if (type === 'RETURN_CUSTOMER' && !hasInvoice) {
    throw new BadRequestError('INVALID_ORIGIN_FOR_TYPE', 'RETURN_CUSTOMER requires original_invoice_id');
  }
  if (type === 'RETURN_SUPPLIER' && !hasTransaction) {
    throw new BadRequestError('INVALID_ORIGIN_FOR_TYPE', 'RETURN_SUPPLIER requires original_inventory_transaction_id');
  }

  if (hasInvoice) {
    const invoice = await invoicesRepository.findById(db, original_invoice_id);
    if (!invoice || invoice.type !== 'SALES' || invoice.status !== 'COMPLETED') {
      throw new BadRequestError('INVALID_ORIGIN_DOCUMENT', 'original_invoice_id must reference a COMPLETED SALES invoice');
    }
  } else {
    const transaction = await inboundsRepository.findAnyById(db, original_inventory_transaction_id);
    if (!transaction || transaction.type !== 'INBOUND' || transaction.status !== 'COMPLETED') {
      throw new BadRequestError(
        'INVALID_ORIGIN_DOCUMENT',
        'original_inventory_transaction_id must reference a COMPLETED INBOUND transaction'
      );
    }
  }

  // Lines may name a unit (return 1 DUS of what was bought as PCS, or the other way round); from here on
  // quantity is the base quantity, and eligibility is per item across all of its lines.
  const resolved = await resolveLineUnits(db, details);
  const requestedByItem = new Map();

  const enriched = [];
  for (const detail of resolved) {
    if (detail.condition === 'DAMAGED' && detail.action !== 'SCRAP') {
      throw new BadRequestError('DAMAGED_MUST_BE_SCRAPPED', `Item ${detail.item_id}: a DAMAGED item must use action SCRAP`);
    }
    if (detail.action === 'REPLACE' && (type !== 'RETURN_CUSTOMER' || detail.condition !== 'GOOD')) {
      throw new BadRequestError(
        'INVALID_REPLACE_ACTION',
        `Item ${detail.item_id}: REPLACE is only valid for RETURN_CUSTOMER with condition GOOD`
      );
    }

    const originLine = hasInvoice
      ? await repository.findInvoiceLine(db, original_invoice_id, detail.item_id)
      : await repository.findTransactionLine(db, original_inventory_transaction_id, detail.item_id);

    if (!originLine) {
      throw new BadRequestError('ITEM_NOT_ON_ORIGINAL_DOCUMENT', `Item ${detail.item_id} is not on the original document`);
    }

    const alreadyReturned = hasInvoice
      ? await repository.sumReturnedQuantityForInvoice(db, original_invoice_id, detail.item_id)
      : await repository.sumReturnedQuantityForTransaction(db, original_inventory_transaction_id, detail.item_id);

    const eligible = subQty(originLine.quantity, alreadyReturned);
    const requested = addQty(requestedByItem.get(detail.item_id) ?? 0, detail.quantity);
    requestedByItem.set(detail.item_id, requested);
    if (requested > eligible) {
      throw new ConflictError(
        'RETURN_QUANTITY_EXCEEDS_ELIGIBLE',
        `Item ${detail.item_id}: return quantity exceeds the eligible remaining quantity of ${eligible}`
      );
    }

    const unitCost = hasInvoice ? originLine.unit_cost : originLine.unit_price;
    enriched.push({ ...detail, unit_cost: unitCost });
  }

  return enriched;
}

export async function listItemReturns(db, query, buIds = null, assignedWarehouseIds = null) {
  const { page, per_page, offset } = parsePagination(query);
  const filter = {
    warehouseId: query.warehouse_id ?? null,
    type: query.type ?? null,
    status: query.status ?? null,
    buIds,
    assignedWarehouseIds
  };
  const [data, total] = await Promise.all([
    repository.findAll(db, { ...filter, limit: per_page, offset }),
    repository.count(db, filter)
  ]);
  return { data, meta: { page, per_page, total } };
}

export async function getItemReturn(db, id) {
  const itemReturn = await repository.findByIdWithDetails(db, id);
  if (!itemReturn) throw new NotFoundError(`Return ${id} not found`);
  return { data: itemReturn };
}

export async function createItemReturn(pool, payload, userId = null, buIds = null) {
  await assertContactInScope(pool, payload.contact_id, buIds);
  await assertItemsInScope(pool, payload.details.map((d) => d.item_id), buIds);
  const enrichedDetails = await assertOriginAndBuildDetails(pool, payload);

  const id = await withTransaction(pool, async (connection) => {
    const returnId = await repository.insertHeader(connection, payload, userId);
    await repository.insertDetails(connection, returnId, enrichedDetails);
    return returnId;
  });

  const created = await repository.findByIdWithDetails(pool, id);

  // No separate "submit" step for returns — a DRAFT is already awaiting
  // admin-bu's approval the moment it's created. Best-effort: a failure
  // here must never fail the create that already succeeded above.
  try {
    const warehouse = await warehousesRepository.findById(pool, created.warehouse_id);
    const typeLabel = created.type === 'RETURN_CUSTOMER' ? 'Retur Pelanggan' : 'Retur Supplier';
    await notifyStakeholders(pool, {
      buId: warehouse?.bu_id ?? null,
      warehouseId: created.warehouse_id,
      warehouseRoles: ['admin-warehouse'],
      title: 'Retur Menunggu Persetujuan',
      body: `${typeLabel} ${created.return_number} menunggu persetujuan Anda.`,
      data: { type: 'return', id: created.id }
    });
  } catch (error) {
    console.warn('[push] return create notification failed', { id, error: error.message });
  }

  return { data: created };
}

export async function updateItemReturn(pool, id, payload, buIds = null) {
  const existing = await repository.findById(pool, id);
  if (!existing) throw new NotFoundError(`Return ${id} not found`);
  if (existing.status !== 'DRAFT') {
    throw new ConflictError('INVALID_STATUS', 'Only a DRAFT return can be updated');
  }
  await assertContactInScope(pool, payload.contact_id, buIds);
  await assertItemsInScope(pool, payload.details.map((d) => d.item_id), buIds);

  const enrichedDetails = await assertOriginAndBuildDetails(pool, {
    type: existing.type,
    original_invoice_id: existing.original_invoice_id,
    original_inventory_transaction_id: existing.original_inventory_transaction_id,
    details: payload.details
  });

  await withTransaction(pool, async (connection) => {
    await repository.updateHeader(connection, id, payload);
    await repository.replaceDetails(connection, id, enrichedDetails);
  });

  const updated = await repository.findByIdWithDetails(pool, id);
  return { data: updated };
}

export async function deleteItemReturn(pool, id) {
  const existing = await repository.findById(pool, id);
  if (!existing) throw new NotFoundError(`Return ${id} not found`);
  if (existing.status !== 'DRAFT') {
    throw new ConflictError('INVALID_STATUS', 'Only a DRAFT return can be deleted');
  }

  await repository.remove(pool, id);
  return { data: { id: Number(id) } };
}

export async function approveItemReturn(pool, id, userId = null) {
  const existing = await repository.findById(pool, id);
  if (!existing) throw new NotFoundError(`Return ${id} not found`);
  if (existing.status !== 'DRAFT') {
    throw new ConflictError('INVALID_STATUS', 'Only a DRAFT return can be approved');
  }

  await repository.markApproved(pool, id, userId);
  const approved = await repository.findByIdWithDetails(pool, id);
  return { data: approved };
}

export async function rejectItemReturn(pool, id) {
  const existing = await repository.findById(pool, id);
  if (!existing) throw new NotFoundError(`Return ${id} not found`);
  if (existing.status !== 'DRAFT' && existing.status !== 'APPROVED') {
    throw new ConflictError('INVALID_STATUS', 'Only a DRAFT or APPROVED return can be rejected');
  }

  await repository.markRejected(pool, id);
  const rejected = await repository.findByIdWithDetails(pool, id);
  return { data: rejected };
}

export async function cancelItemReturn(pool, id) {
  const existing = await repository.findById(pool, id);
  if (!existing) throw new NotFoundError(`Return ${id} not found`);
  if (existing.status !== 'DRAFT' && existing.status !== 'APPROVED') {
    throw new ConflictError('INVALID_STATUS', 'Only a DRAFT or APPROVED return can be cancelled');
  }

  await repository.markCancelled(pool, id);
  const cancelled = await repository.findByIdWithDetails(pool, id);
  return { data: cancelled };
}

// GOOD (RESTOCK or REPLACE) lines return to stock at their historical cost.
// DAMAGED (SCRAP) lines are skipped entirely: no stock, mutation, or cost layer.
// Returns the replacement OUTBOUND transaction id, or null if no REPLACE lines exist.
// Quantities and unit_cost here are per BASE unit; lines of one item move stock together.
async function completeCustomerReturn(connection, itemReturn, details, userId) {
  const returnSource = { source_type: 'RETURN', source_id: itemReturn.id, return_id: itemReturn.id };
  for (const group of groupLinesByItem(details.filter((detail) => detail.condition !== 'DAMAGED'))) {
    await stockIn(connection, {
      warehouseId: itemReturn.warehouse_id,
      itemId: group.item_id,
      type: 'RETURN_IN',
      layers: group.lines.map((line) => ({ quantity: line.quantity, unitCost: line.unit_cost })),
      totalCost:
        group.lines.length === 1
          ? group.lines[0].total_cost
          : group.lines.reduce((sum, line) => sum + Number(line.total_cost), 0).toFixed(2),
      source: returnSource
    });
  }

  const replacementLines = details
    .filter((detail) => detail.condition !== 'DAMAGED' && detail.action === 'REPLACE')
    .map((detail) => ({
      item_id: detail.item_id,
      unit_id: detail.unit_id ?? null,
      unit_name: detail.unit_name ?? null,
      conversion_factor: detail.conversion_factor ?? 1,
      unit_quantity: detail.unit_quantity ?? detail.quantity,
      quantity: detail.quantity,
      unit_price: 0
    }));

  if (replacementLines.length === 0) return null;

  const replacementTransactionId = await outboundsRepository.insertHeader(connection, {
    warehouse_id: itemReturn.warehouse_id,
    contact_id: itemReturn.contact_id,
    transaction_date: itemReturn.return_date,
    notes: `Replacement for return ${itemReturn.return_number}`
  }, userId);
  await outboundsRepository.insertDetails(connection, replacementTransactionId, replacementLines);

  for (const group of groupLinesByItem(replacementLines)) {
    await stockOut(connection, {
      warehouseId: itemReturn.warehouse_id,
      itemId: group.item_id,
      quantity: group.quantity,
      source: {
        source_type: 'INVENTORY_TRANSACTION',
        source_id: replacementTransactionId,
        inventory_transaction_id: replacementTransactionId
      },
      insufficientMessage: `Insufficient replacement stock for item ${group.item_id}`
    });
  }

  await outboundsRepository.markCompleted(connection, replacementTransactionId, userId);
  return replacementTransactionId;
}

// Every supplier-return line leaves stock via FIFO, regardless of condition/action.
async function completeSupplierReturn(connection, itemReturn, details) {
  for (const group of groupLinesByItem(details)) {
    await stockOut(connection, {
      warehouseId: itemReturn.warehouse_id,
      itemId: group.item_id,
      quantity: group.quantity,
      type: 'RETURN_OUT',
      source: { source_type: 'RETURN', source_id: itemReturn.id, return_id: itemReturn.id }
    });
  }

  return null;
}

export async function completeItemReturn(pool, id, { idempotencyKey, endpoint, body, ttlHours, userId = null }) {
  let affectedPairs = [];
  const result = await withTransaction(pool, (connection) =>
    withIdempotency(connection, { key: idempotencyKey, endpoint, body, ttlHours }, async () => {
      const itemReturn = await repository.findByIdForUpdate(connection, id);
      if (!itemReturn) throw new NotFoundError(`Return ${id} not found`);
      if (itemReturn.status !== 'APPROVED') {
        throw new ConflictError('INVALID_STATUS', 'Only an APPROVED return can be completed');
      }

      const details = await repository.findDetails(connection, id);
      // A RETURN_SUPPLIER sends everything back out; a RETURN_CUSTOMER only
      // decrements on REPLACE lines. Checking every touched item regardless
      // is harmless — a line that only added stock just won't be low/out.
      affectedPairs = details.map((d) => ({ warehouseId: itemReturn.warehouse_id, itemId: d.item_id }));

      const replacementTransactionId =
        itemReturn.type === 'RETURN_CUSTOMER'
          ? await completeCustomerReturn(connection, itemReturn, details, userId)
          : await completeSupplierReturn(connection, itemReturn, details);

      await repository.markCompleted(connection, id, replacementTransactionId, userId);
      const completed = await repository.findByIdWithDetails(connection, id);

      return { statusCode: 200, body: { data: completed } };
    })
  );

  // Best-effort, after the transaction has committed — never inside it,
  // a push-notification network call must not hold a row lock open.
  if (affectedPairs.length > 0) {
    checkLowStock(pool, affectedPairs).catch(() => {});
  }
  return result;
}
