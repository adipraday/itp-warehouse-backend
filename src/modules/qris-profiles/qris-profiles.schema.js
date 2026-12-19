const profileProperties = {
  id: { type: 'integer' },
  bu_id: { type: 'integer' },
  // null = the business unit's default, used by every warehouse that has no QRIS of its own.
  warehouse_id: { type: ['integer', 'null'] },
  warehouse_name: { type: ['string', 'null'] },
  // The decoded QR content (EMVCo). The apps draw the QR from it.
  qr_string: { type: 'string' },
  merchant_name: { type: 'string' },
  merchant_city: { type: ['string', 'null'] },
  nmid: { type: ['string', 'null'] },
  active: { type: 'boolean' },
  created_by: { type: ['integer', 'null'] },
  updated_by: { type: ['integer', 'null'] },
  created_at: { type: 'string' },
  updated_at: { type: 'string' }
};

const profile = { type: 'object', properties: profileProperties };
const nullableProfile = { type: ['object', 'null'], properties: profileProperties };

const errorResponse = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: { code: { type: 'string' }, message: { type: 'string' }, details: { type: 'array' } }
    }
  }
};

// Length is judged by parseQris (QRIS_MALFORMED), so a scanned non-QRIS code gets a clear message.
const qrString = { type: 'string', minLength: 1, maxLength: 4096 };

export const listQrisProfilesSchema = {
  tags: ['qris-profiles'],
  querystring: { type: 'object', properties: { bu_id: { type: 'integer' } } },
  response: { 200: { type: 'object', properties: { data: { type: 'array', items: profile } } } }
};

export const previewQrisSchema = {
  tags: ['qris-profiles'],
  body: { type: 'object', required: ['qr_string'], additionalProperties: false, properties: { qr_string: qrString } },
  response: {
    200: {
      type: 'object',
      properties: {
        data: {
          type: 'object',
          properties: { merchant_name: { type: 'string' }, merchant_city: { type: ['string', 'null'] }, nmid: { type: ['string', 'null'] } }
        }
      }
    },
    400: errorResponse
  }
};

export const upsertQrisProfileSchema = {
  tags: ['qris-profiles'],
  body: {
    type: 'object',
    required: ['qr_string'],
    additionalProperties: false,
    properties: {
      // Omit or null for the business unit's default.
      warehouse_id: { type: ['integer', 'null'] },
      // Only for a business-unit default; ignored for a warehouse profile (taken from the warehouse).
      bu_id: { type: 'integer' },
      qr_string: qrString,
      active: { type: 'boolean', default: true }
    }
  },
  response: { 200: { type: 'object', properties: { data: profile } }, 400: errorResponse, 403: errorResponse, 404: errorResponse }
};

export const deleteQrisProfileSchema = {
  tags: ['qris-profiles'],
  params: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
  response: {
    200: { type: 'object', properties: { data: { type: 'object', properties: { id: { type: 'integer' } } } } },
    403: errorResponse,
    404: errorResponse
  }
};

export const warehouseQrisSchema = {
  tags: ['qris-profiles'],
  params: { type: 'object', required: ['warehouseId'], properties: { warehouseId: { type: 'integer' } } },
  response: { 200: { type: 'object', properties: { data: nullableProfile } }, 403: errorResponse, 404: errorResponse }
};
