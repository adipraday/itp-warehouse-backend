import { guard } from '../../shared/auth/role-matrix.js';
import * as service from './qris-profiles.service.js';
import {
  listQrisProfilesSchema,
  previewQrisSchema,
  upsertQrisProfileSchema,
  deleteQrisProfileSchema,
  warehouseQrisSchema
} from './qris-profiles.schema.js';

const write = { onRequest: guard('qris-profiles', 'write') };

export async function qrisProfilesRoutes(app) {
  app.get('/', { schema: listQrisProfilesSchema }, async (request) => {
    return service.listProfiles(app.db, request.query, request.userContext);
  });

  // Register side: the QR to show for one warehouse (its own, else the BU default), or null.
  app.get('/warehouse/:warehouseId', { schema: warehouseQrisSchema }, async (request) => {
    return service.getForWarehouse(app.db, request.params.warehouseId, request.userContext);
  });

  app.post('/preview', { ...write, schema: previewQrisSchema }, async (request) => {
    return service.previewQris(request.body);
  });

  app.put('/', { ...write, schema: upsertQrisProfileSchema }, async (request) => {
    return service.upsertProfile(app.db, request.body, request.userContext);
  });

  app.delete('/:id', { ...write, schema: deleteQrisProfileSchema }, async (request) => {
    return service.deleteProfile(app.db, request.params.id, request.userContext);
  });
}
