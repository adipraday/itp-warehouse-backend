import { BadRequestError } from '../../shared/errors/app-error.js';

// QRIS is an EMVCo merchant-presented QR: a run of TLV fields, each "IIllvalue" (2-digit id,
// 2-digit length, value). Field 63 closes the string with a CRC-16/CCITT-FALSE over everything
// before its 4 hex digits, "6304" included. See docs/desain-qris.md §4.1.
//
// Only what Warkas needs is read: who the merchant is (59, 60, NMID in 51) and whether the QR is
// static (01 = "11"). A store's printed sticker is static; a dynamic QR carries one fixed amount
// and would charge every sale the same.

export function crc16(text) {
  let crc = 0xffff;
  for (const byte of Buffer.from(text, 'utf8')) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
      crc &= 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function invalid(code, message) {
  return new BadRequestError(code, message);
}

export function parseTlv(text) {
  const fields = new Map();
  let i = 0;
  while (i < text.length) {
    const id = text.slice(i, i + 2);
    const length = Number(text.slice(i + 2, i + 4));
    if (!/^\d{2}$/.test(id) || !/^\d{2}$/.test(text.slice(i + 2, i + 4)) || i + 4 + length > text.length) {
      throw invalid('QRIS_MALFORMED', 'The QR content is not a valid QRIS code');
    }
    fields.set(id, text.slice(i + 4, i + 4 + length));
    i += 4 + length;
  }
  return fields;
}

// Merchant account fields 26-51. QRIS puts its national entry in 51 with GUI "ID.CO.QRIS.WWW" and
// the NMID in sub-field 02; some issuers carry it in 26-45 instead, so every one is looked at.
function findNmid(fields) {
  for (let id = 26; id <= 51; id += 1) {
    const value = fields.get(String(id));
    if (!value) continue;
    let sub;
    try {
      sub = parseTlv(value);
    } catch {
      continue;
    }
    if ((sub.get('00') ?? '').toUpperCase().startsWith('ID.CO.QRIS') && sub.get('02')) return sub.get('02');
  }
  return null;
}

/**
 * Validates a QRIS string and reads the merchant out of it.
 * @returns {{ qrString: string, merchantName: string, merchantCity: string|null, nmid: string|null, isStatic: boolean }}
 */
export function parseQris(raw) {
  const qrString = String(raw ?? '').trim();
  if (!qrString.startsWith('000201') || qrString.length < 30 || qrString.length > 512) {
    throw invalid('QRIS_MALFORMED', 'The QR content is not a valid QRIS code');
  }
  const crcAt = qrString.length - 8;
  if (qrString.slice(crcAt, crcAt + 4) !== '6304') {
    throw invalid('QRIS_MALFORMED', 'The QR content is not a valid QRIS code');
  }
  if (crc16(qrString.slice(0, crcAt + 4)) !== qrString.slice(crcAt + 4).toUpperCase()) {
    throw invalid('QRIS_CHECKSUM', 'The QR checksum does not match; scan the code again');
  }

  const fields = parseTlv(qrString);
  const hasMerchantAccount = [...fields.keys()].some((id) => Number(id) >= 26 && Number(id) <= 51);
  if (!hasMerchantAccount || fields.get('58') !== 'ID' || fields.get('53') !== '360') {
    throw invalid('QRIS_NOT_INDONESIAN', 'This QR is not an Indonesian QRIS payment code');
  }
  if (fields.get('01') === '12' || fields.has('54')) {
    throw invalid('QRIS_NOT_STATIC', 'This is a one-time QR with a fixed amount; use the store\'s printed (static) QRIS');
  }
  const merchantName = (fields.get('59') ?? '').trim();
  if (!merchantName) throw invalid('QRIS_MALFORMED', 'The QR has no merchant name');

  return {
    qrString,
    merchantName: merchantName.slice(0, 64),
    merchantCity: fields.get('60')?.trim().slice(0, 32) || null,
    nmid: findNmid(fields)?.slice(0, 32) ?? null,
    isStatic: true
  };
}
