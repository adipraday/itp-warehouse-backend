// Quantities are DECIMAL(15,3) in the database. JS floats drift on repeated addition/subtraction
// (0.1 + 0.2 !== 0.3), so every running total or comparison of quantities goes through these and
// is snapped back to three decimals first. With whole-number quantities they change nothing.
export const QUANTITY_SCALE = 3;
const FACTOR = 10 ** QUANTITY_SCALE;

export function roundQty(value) {
  return Math.round(Number(value) * FACTOR) / FACTOR;
}

export function addQty(a, b) {
  return roundQty(Number(a) + Number(b));
}

export function subQty(a, b) {
  return roundQty(Number(a) - Number(b));
}

export function qtyEquals(a, b) {
  return roundQty(a) === roundQty(b);
}
