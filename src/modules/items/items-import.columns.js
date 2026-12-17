// Multi-unit columns of the item import/export file (multi-satuan Fase D). The base unit is column
// `unit` (think of it as "satuan_1"); up to three extra units follow as satuan_2..satuan_4, each with
// its conversion factor (isi_N, in base units), optional barcode_N and optional harga_N (selling
// price per that unit). boleh_desimal switches decimal quantities on for kg/liter items.
export const UNIT_SLOTS = [2, 3, 4];

export const UNIT_HEADERS = UNIT_SLOTS.flatMap((n) => [`satuan_${n}`, `isi_${n}`, `barcode_${n}`, `harga_${n}`]);

export const ALLOW_DECIMAL_HEADER = 'boleh_desimal';

const TRUE_WORDS = new Set(['1', 'ya', 'y', 'yes', 'true', 'benar']);
const FALSE_WORDS = new Set(['0', 'tidak', 't', 'no', 'n', 'false', 'salah']);

// null = not given (keep what the item has); undefined = unreadable.
export function parseFlag(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : undefined;
  const word = String(value).trim().toLowerCase();
  if (word === '') return null;
  if (TRUE_WORDS.has(word)) return true;
  if (FALSE_WORDS.has(word)) return false;
  return undefined;
}

export function flagLabel(value) {
  return Boolean(Number(value ?? 0)) ? 'ya' : 'tidak';
}

// The item's extra units (smallest first, as the repository returns them) spread over the
// satuan_N columns of one export row.
export function unitColumns(units = []) {
  const columns = {};
  UNIT_SLOTS.forEach((n, i) => {
    const unit = units[i];
    columns[`satuan_${n}`] = unit?.name ?? '';
    columns[`isi_${n}`] = unit ? Number(unit.conversion_factor) : '';
    columns[`barcode_${n}`] = unit?.barcode ?? '';
    columns[`harga_${n}`] = unit?.selling_price ?? '';
  });
  return columns;
}
