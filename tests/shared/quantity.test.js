import { describe, it, expect } from 'vitest';
import { roundQty, addQty, subQty, qtyEquals } from '../../src/shared/quantity.js';
import { castQuantityDecimal } from '../../src/config/database.js';

describe('quantity helpers', () => {
  it('keep whole numbers unchanged', () => {
    expect(addQty(3, 4)).toBe(7);
    expect(subQty(10, 4)).toBe(6);
    expect(qtyEquals(5, 5)).toBe(true);
  });

  it('cancel float drift at three decimals', () => {
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(addQty(0.1, 0.2)).toBe(0.3);
    expect(subQty(1, 0.9)).toBe(0.1);
    expect(qtyEquals(0.1 + 0.2, 0.3)).toBe(true);
    expect(roundQty('2.5004')).toBe(2.5);
  });

  it('accept numeric strings', () => {
    expect(addQty('1.250', '0.750')).toBe(2);
  });
});

describe('castQuantityDecimal', () => {
  const decimalField = (text) => ({ type: 'NEWDECIMAL', string: () => text });
  const next = () => 'NEXT';

  it('turns scale-3 decimals (quantities) into numbers', () => {
    expect(castQuantityDecimal(decimalField('12.000'), next)).toBe(12);
    expect(castQuantityDecimal(decimalField('0.250'), next)).toBe(0.25);
    expect(castQuantityDecimal(decimalField('-3.500'), next)).toBe(-3.5);
  });

  it('leaves money and cost decimals as strings', () => {
    expect(castQuantityDecimal(decimalField('15000.00'), next)).toBe('15000.00');
    expect(castQuantityDecimal(decimalField('4166.666667'), next)).toBe('4166.666667');
    expect(castQuantityDecimal(decimalField('12'), next)).toBe('12');
  });

  it('passes NULL through and leaves other types to mysql2', () => {
    expect(castQuantityDecimal(decimalField(null), next)).toBe(null);
    expect(castQuantityDecimal({ type: 'LONG' }, next)).toBe('NEXT');
  });
});
