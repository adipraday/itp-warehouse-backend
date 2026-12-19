import { describe, it, expect, vi, beforeEach } from 'vitest';
import { crc16, parseQris } from '../../src/modules/qris-profiles/qris-emv.js';
import * as repository from '../../src/modules/qris-profiles/qris-profiles.repository.js';
import * as warehousesRepository from '../../src/modules/warehouses/warehouses.repository.js';
import * as service from '../../src/modules/qris-profiles/qris-profiles.service.js';

vi.mock('../../src/modules/qris-profiles/qris-profiles.repository.js');
vi.mock('../../src/modules/warehouses/warehouses.repository.js');

const tlv = (id, value) => `${id}${String(value.length).padStart(2, '0')}${value}`;

// A static QRIS the way an Indonesian acquirer prints it, with a correct CRC.
function buildQris({ initiation = '11', fields = {}, crc = null } = {}) {
  const base = {
    '00': '01',
    '01': initiation,
    '26': tlv('00', 'ID.CO.BANKXYZ.WWW') + tlv('01', '936000140000012345') + tlv('02', '000123456789') + tlv('03', 'UMI'),
    '51': tlv('00', 'ID.CO.QRIS.WWW') + tlv('02', 'ID1023456789012') + tlv('03', 'UMI'),
    '52': '5411',
    '53': '360',
    '58': 'ID',
    '59': 'TOKO MAKMUR JAYA',
    '60': 'BANDUNG',
    '61': '40111',
    ...fields
  };
  const body = Object.keys(base)
    .filter((id) => base[id] != null)
    .sort()
    .map((id) => tlv(id, base[id]))
    .join('') + '6304';
  return body + (crc ?? crc16(body));
}

describe('crc16 (CRC-16/CCITT-FALSE)', () => {
  it('matches the standard check value', () => {
    expect(crc16('123456789')).toBe('29B1');
  });
});

describe('parseQris', () => {
  it('reads merchant name, city and NMID from a static QRIS', () => {
    expect(parseQris(`  ${buildQris()}\n`)).toEqual({
      qrString: buildQris(),
      merchantName: 'TOKO MAKMUR JAYA',
      merchantCity: 'BANDUNG',
      nmid: 'ID1023456789012',
      isStatic: true
    });
  });

  it('rejects a wrong checksum, text that is no QRIS and a broken length', () => {
    expect(() => parseQris(buildQris({ crc: '0000' }))).toThrow(expect.objectContaining({ code: 'QRIS_CHECKSUM' }));
    expect(() => parseQris('https://example.com/bukan-qris-sama-sekali')).toThrow(
      expect.objectContaining({ code: 'QRIS_MALFORMED' })
    );
    const broken = '000201010211' + '5999TOKO' + '6304';
    expect(() => parseQris(broken + crc16(broken))).toThrow(expect.objectContaining({ code: 'QRIS_MALFORMED' }));
  });

  it('rejects a one-time QR with a fixed amount', () => {
    expect(() => parseQris(buildQris({ initiation: '12', fields: { '54': '15000' } }))).toThrow(
      expect.objectContaining({ code: 'QRIS_NOT_STATIC', statusCode: 400 })
    );
  });

  it('rejects a payment QR from another country or without a merchant account', () => {
    expect(() => parseQris(buildQris({ fields: { '58': 'SG', '53': '702' } }))).toThrow(
      expect.objectContaining({ code: 'QRIS_NOT_INDONESIAN' })
    );
    expect(() => parseQris(buildQris({ fields: { '26': null, '51': null } }))).toThrow(
      expect.objectContaining({ code: 'QRIS_NOT_INDONESIAN' })
    );
  });

  it('accepts a QRIS without the national 51 field, NMID then unknown', () => {
    expect(parseQris(buildQris({ fields: { '51': null } })).nmid).toBeNull();
  });
});

describe('qris-profiles.service', () => {
  const db = {};
  const adminBu = { userId: 1, role: 'admin-bu', buId: 10, buIds: [10], assignedWarehouseIds: null };
  const adminWarehouse = { userId: 2, role: 'admin-warehouse', buId: 10, buIds: [10], assignedWarehouseIds: [5] };

  beforeEach(() => {
    vi.resetAllMocks();
    warehousesRepository.findById.mockImplementation(async (_db, id) =>
      ({ 5: { id: 5, bu_id: 10 }, 6: { id: 6, bu_id: 10 }, 9: { id: 9, bu_id: 99 } })[id] ?? null
    );
    repository.upsert.mockImplementation(async (_db, row) => ({ id: 1, ...row }));
  });

  it('saves a warehouse profile in the warehouse\'s BU with the parsed merchant', async () => {
    await service.upsertProfile(db, { warehouse_id: 5, qr_string: buildQris() }, adminWarehouse);
    expect(repository.upsert).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ buId: 10, warehouseId: 5, merchantName: 'TOKO MAKMUR JAYA', nmid: 'ID1023456789012', active: true }),
      2
    );
  });

  it('saves the BU default for admin-bu in their own BU', async () => {
    await service.upsertProfile(db, { qr_string: buildQris(), active: false }, adminBu);
    expect(repository.upsert).toHaveBeenCalledWith(db, expect.objectContaining({ buId: 10, warehouseId: null, active: false }), 1);
  });

  it('refuses another BU, another warehouse, and the BU default for admin-warehouse', async () => {
    await expect(service.upsertProfile(db, { warehouse_id: 9, qr_string: buildQris() }, adminBu)).rejects.toMatchObject({
      statusCode: 403
    });
    await expect(service.upsertProfile(db, { qr_string: buildQris(), bu_id: 99 }, adminBu)).rejects.toMatchObject({
      statusCode: 403
    });
    await expect(service.upsertProfile(db, { warehouse_id: 6, qr_string: buildQris() }, adminWarehouse)).rejects.toMatchObject({
      statusCode: 403
    });
    await expect(service.upsertProfile(db, { qr_string: buildQris() }, adminWarehouse)).rejects.toMatchObject({
      statusCode: 403
    });
    expect(repository.upsert).not.toHaveBeenCalled();
  });

  it('does not save an invalid QR', async () => {
    await expect(service.upsertProfile(db, { warehouse_id: 5, qr_string: buildQris({ crc: 'FFFF' }) }, adminBu)).rejects.toMatchObject({
      code: 'QRIS_CHECKSUM'
    });
    expect(repository.upsert).not.toHaveBeenCalled();
  });

  it('gives the register its warehouse\'s QR (or the BU default) and keeps it within scope', async () => {
    repository.findActiveForWarehouse.mockResolvedValue({ id: 3, warehouse_id: null });
    await expect(service.getForWarehouse(db, 5, adminWarehouse)).resolves.toEqual({ data: { id: 3, warehouse_id: null } });
    expect(repository.findActiveForWarehouse).toHaveBeenCalledWith(db, 10, 5);

    await expect(service.getForWarehouse(db, 6, adminWarehouse)).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.getForWarehouse(db, 9, adminBu)).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.getForWarehouse(db, 404, adminBu)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('deletes only a profile the caller may change', async () => {
    repository.findById.mockResolvedValue({ id: 3, bu_id: 10, warehouse_id: null });
    await expect(service.deleteProfile(db, 3, adminWarehouse)).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.deleteProfile(db, 3, adminBu)).resolves.toEqual({ data: { id: 3 } });
    expect(repository.remove).toHaveBeenCalledWith(db, 3);
  });

  it('previews the merchant without saving', () => {
    expect(service.previewQris({ qr_string: buildQris() })).toEqual({
      data: { merchant_name: 'TOKO MAKMUR JAYA', merchant_city: 'BANDUNG', nmid: 'ID1023456789012' }
    });
  });
});
