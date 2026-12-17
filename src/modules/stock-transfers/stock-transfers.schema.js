const detailProperties = {
  id: { type: 'integer' },
  item_id: { type: 'integer' },
  sku: { type: 'string' },
  name: { type: 'string' },
  // Unit the line was entered in (null = the item's base unit) and how much of it; quantity is always
  // the base quantity that moved stock. See docs/desain-multi-satuan.md.
  unit_id: { type: ['integer', 'null'] },
  unit_name: { type: ['string', 'null'] },
  conversion_factor: { type: 'number' },
  unit_quantity: { type: 'number' },
  quantity: { type: 'number' }
};

const headerProperties = {
  id: { type: 'integer' },
  transfer_number: { type: 'string' },
  source_warehouse_id: { type: 'integer' },
  destination_warehouse_id: { type: 'integer' },
  status: { type: 'string' },
  reversal_of_transfer_id: { type: ['integer', 'null'] },
  reversal_reason: { type: ['string', 'null'] },
  transfer_date: { type: 'string' },
  notes: { type: ['string', 'null'] },
  created_by: { type: ['integer', 'null'] },
  approved_by: { type: ['integer', 'null'] },
  completed_by: { type: ['integer', 'null'] },
  approved_at: { type: ['string', 'null'] },
  completed_at: { type: ['string', 'null'] },
  cancelled_at: { type: ['string', 'null'] },
  created_at: { type: 'string' },
  updated_at: { type: 'string' }
};

const documentProperties = {
  ...headerProperties,
  details: { type: 'array', items: { type: 'object', properties: detailProperties } }
};

const paginationMeta = {
  type: 'object',
  properties: {
    page: { type: 'integer' },
    per_page: { type: 'integer' },
    total: { type: 'integer' }
  }
};

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'integer' } }
};

const errorResponse = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        details: { type: 'array' }
      }
    }
  }
};

const idempotencyHeaders = {
  type: 'object',
  required: ['idempotency-key'],
  properties: {
    'idempotency-key': { type: 'string', minLength: 1, maxLength: 255 }
  }
};

const listQuerystring = {
  type: 'object',
  properties: {
    source_warehouse_id: { type: 'integer' },
    destination_warehouse_id: { type: 'integer' },
    status: { type: 'string', enum: ['DRAFT', 'APPROVED', 'COMPLETED', 'CANCELLED'] },
    page: { type: 'integer', minimum: 1, default: 1 },
    per_page: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
  }
};

const detailItem = {
  type: 'object',
  required: ['item_id', 'quantity'],
  additionalProperties: false,
  properties: {
    item_id: { type: 'integer' },
    // Optional unit of the item (DUS, PAK, ...); quantity is then counted in that unit.
    unit_id: { type: ['integer', 'null'], minimum: 1 },
    quantity: { type: 'number', exclusiveMinimum: 0, maximum: 999999999 }
  }
};

const documentBody = {
  type: 'object',
  required: ['source_warehouse_id', 'destination_warehouse_id', 'transfer_date', 'details'],
  additionalProperties: false,
  properties: {
    source_warehouse_id: { type: 'integer' },
    destination_warehouse_id: { type: 'integer' },
    transfer_date: { type: 'string', format: 'date' },
    notes: { type: ['string', 'null'], maxLength: 65535 },
    reversal_of_transfer_id: { type: ['integer', 'null'] },
    reversal_reason: { type: ['string', 'null'], maxLength: 65535 },
    details: { type: 'array', minItems: 1, items: detailItem }
  }
};

export const listStockTransfersSchema = {
  tags: ['stock-transfers'],
  querystring: listQuerystring,
  response: {
    200: {
      type: 'object',
      properties: {
        data: { type: 'array', items: { type: 'object', properties: headerProperties } },
        meta: paginationMeta
      }
    }
  }
};

export const getStockTransferSchema = {
  tags: ['stock-transfers'],
  params: idParams,
  response: {
    200: { type: 'object', properties: { data: { type: 'object', properties: documentProperties } } },
    404: errorResponse
  }
};

export const createStockTransferSchema = {
  tags: ['stock-transfers'],
  body: documentBody,
  response: {
    201: { type: 'object', properties: { data: { type: 'object', properties: documentProperties } } },
    400: errorResponse,
    409: errorResponse
  }
};

export const updateStockTransferSchema = {
  tags: ['stock-transfers'],
  params: idParams,
  body: documentBody,
  response: {
    200: { type: 'object', properties: { data: { type: 'object', properties: documentProperties } } },
    404: errorResponse,
    409: errorResponse
  }
};

export const deleteStockTransferSchema = {
  tags: ['stock-transfers'],
  params: idParams,
  response: {
    200: { type: 'object', properties: { data: { type: 'object', properties: { id: { type: 'integer' } } } } },
    404: errorResponse,
    409: errorResponse
  }
};

export const approveStockTransferSchema = {
  tags: ['stock-transfers'],
  params: idParams,
  response: {
    200: { type: 'object', properties: { data: { type: 'object', properties: documentProperties } } },
    404: errorResponse,
    409: errorResponse
  }
};

export const completeStockTransferSchema = {
  tags: ['stock-transfers'],
  params: idParams,
  headers: idempotencyHeaders,
  response: {
    200: { type: 'object', properties: { data: { type: 'object', properties: documentProperties } } },
    404: errorResponse,
    409: errorResponse
  }
};

export const cancelStockTransferSchema = {
  tags: ['stock-transfers'],
  params: idParams,
  response: {
    200: { type: 'object', properties: { data: { type: 'object', properties: documentProperties } } },
    404: errorResponse,
    409: errorResponse
  }
};
