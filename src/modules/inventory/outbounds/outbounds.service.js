import { NotFoundError, ConflictError, BadRequestError } from '../../../shared/errors/app-error.js';
import { parsePagination } from '../../../shared/utils/pagination.js';
import { withTransaction } from '../../../shared/database/transaction.js';
import { withIdempotency } from '../../../shared/idempotency/idempotency.guard.js';
import * as repository from './outbounds.repository.js';
import { stockOut } from '../stock-movements.js';
import { resolveLineUnits, groupLinesByItem } from '../../items/item-units.resolver.js';
import { assertItemsInScope, assertContactInScope } from '../../../shared/auth/master-data-scope.js';
import * as warehousesRepository from '../../warehouses/warehouses.repository.js';
import { checkLowStock } from '../../../shared/notifications/stock-alerts.js';
import { notifyStakeholders, WAREHOUSE_STAFF_ROLES } from '../../../shared/notifications/push.js';

async function assertReversalTarget(db, reversalOfTransactionId, reversalReason) {
  if (!reversalOfTransactionId) return;
  if (!reversalReason) {
    throw new BadRequestError('REVERSAL_REASON_REQUIRED', 'reversal_reason is required when reversal_of_transaction_id is set');
  }
  const original = await repository.findAnyById(db, reversalOfTransactionId);
  if (!original || original.status !== 'COMPLETED') {
    throw new BadRequestError('INVALID_REVERSAL_TARGET', 'reversal_of_transaction_id must reference a COMPLETED transaction');
  }
}

export async function listOutbounds(db, query, buIds = null, assignedWarehouseIds = null) {
  const { page, per_page, offset } = parsePagination(query);
  const filter = {
    warehouseId: query.warehouse_id ?? null,
    status: query.status ?? null,
    from: query.from ?? null,
    to: query.to ?? null,
    buIds,
    assignedWarehouseIds
  };
  const [data, total] = await Promise.all([
    repository.findAll(db, { ...filter, limit: per_page, offset }),
    repository.count(db, filter)
  ]);
  return { data, meta: { page, per_page, total } };
}

export async function getOutbound(db, id) {
  const outbound = await repository.findByIdWithDetails(db, id);
  if (!outbound) throw new NotFoundError(`Outbound ${id} not found`);
  return { data: outbound };
}

export async function createOutbound(pool, payload, userId = null, buIds = null) {
  await assertReversalTarget(pool, payload.reversal_of_transaction_id, payload.reversal_reason);
  await assertContactInScope(pool, payload.contact_id, buIds);
  await assertItemsInScope(pool, payload.details.map((d) => d.item_id), buIds);
  const details = await resolveLineUnits(pool, payload.details);

  const id = await withTransaction(pool, async (connection) => {
    const transactionId = await repository.insertHeader(connection, payload, userId);
    await repository.insertDetails(connection, transactionId, details);
    return transactionId;
  });

  const created = await repository.findByIdWithDetails(pool, id);
  return { data: created };
}

export async function updateOutbound(pool, id, payload, buIds = null) {
  const existing = await repository.findById(pool, id);
  if (!existing) throw new NotFoundError(`Outbound ${id} not found`);
  if (existing.status !== 'DRAFT') {
    throw new ConflictError('INVALID_STATUS', 'Only a DRAFT outbound can be updated');
  }
  await assertContactInScope(pool, payload.contact_id, buIds);
  await assertItemsInScope(pool, payload.details.map((d) => d.item_id), buIds);
  const details = await resolveLineUnits(pool, payload.details);

  await withTransaction(pool, async (connection) => {
    await repository.updateHeader(connection, id, payload);
    await repository.replaceDetails(connection, id, details);
  });

  const updated = await repository.findByIdWithDetails(pool, id);
  return { data: updated };
}

export async function deleteOutbound(pool, id) {
  const existing = await repository.findById(pool, id);
  if (!existing) throw new NotFoundError(`Outbound ${id} not found`);
  if (existing.status !== 'DRAFT') {
    throw new ConflictError('INVALID_STATUS', 'Only a DRAFT outbound can be deleted');
  }

  await repository.remove(pool, id);
  return { data: { id: Number(id) } };
}

export async function cancelOutbound(pool, id) {
  const existing = await repository.findById(pool, id);
  if (!existing) throw new NotFoundError(`Outbound ${id} not found`);
  if (existing.status !== 'DRAFT') {
    throw new ConflictError('INVALID_STATUS', 'Only a DRAFT outbound can be cancelled');
  }

  await repository.markCancelled(pool, id);
  const cancelled = await repository.findByIdWithDetails(pool, id);
  return { data: cancelled };
}

export async function completeOutbound(pool, id, { idempotencyKey, endpoint, body, ttlHours, userId = null }) {
  let affectedPairs = [];
  const result = await withTransaction(pool, (connection) =>
    withIdempotency(connection, { key: idempotencyKey, endpoint, body, ttlHours }, async () => {
      const transaction = await repository.findByIdForUpdate(connection, id);
      if (!transaction) throw new NotFoundError(`Outbound ${id} not found`);
      if (transaction.status !== 'DRAFT') {
        throw new ConflictError('INVALID_STATUS', 'Only a DRAFT outbound can be completed');
      }

      const details = await repository.findDetails(connection, id);
      affectedPairs = details.map((d) => ({ warehouseId: transaction.warehouse_id, itemId: d.item_id }));

      for (const group of groupLinesByItem(details)) {
        await stockOut(connection, {
          warehouseId: transaction.warehouse_id,
          itemId: group.item_id,
          quantity: group.quantity,
          source: { source_type: 'INVENTORY_TRANSACTION', source_id: transaction.id, inventory_transaction_id: transaction.id }
        });
      }

      await repository.markCompleted(connection, id, userId);
      const completed = await repository.findByIdWithDetails(connection, id);

      return { statusCode: 200, body: { data: completed } };
    })
  );

  // Best-effort, after the transaction has committed — never inside it,
  // a push-notification network call must not hold a row lock open. Skip
  // on `replayed` (a retried Idempotency-Key) — that work already happened
  // and already notified the first time.
  if (affectedPairs.length > 0) {
    checkLowStock(pool, affectedPairs).catch(() => {});
  }
  if (!result.replayed) {
    const completed = result.body.data;
    try {
      const warehouse = await warehousesRepository.findById(pool, completed.warehouse_id);
      await notifyStakeholders(pool, {
        buId: warehouse?.bu_id ?? null,
        warehouseId: completed.warehouse_id,
        warehouseRoles: WAREHOUSE_STAFF_ROLES,
        title: 'Outbound Selesai',
        body: `${completed.transaction_number} telah selesai diproses.`,
        data: { type: 'outbound', id: completed.id }
      });
    } catch (error) {
      console.warn('[push] outbound complete notification failed', { id, error: error.message });
    }
  }
  return result;
}
