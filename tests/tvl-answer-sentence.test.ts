// The answer sentence a written reference would take: the figure to the CENT, with thousands separators and one
// sign. A suite that never tried a negative number is how "--1,234,567.89" got through the first version of this,
// so the negative cases are the point of this file, not an afterthought.
import { describe, expect, it } from 'vitest';
import { centUsd } from '../src/handlers/tvl';

describe('centUsd', () => {
  it.each([
    [14529858438.6754, '14,529,858,438.68'],
    [984891071.4012, '984,891,071.40'],
    [0, '0.00'],
    [1, '1.00'],
    [999999999, '999,999,999.00'],
  ])('states %s to the cent as %s', (value, expected) => {
    expect(centUsd(value)).toBe(expected);
  });

  it.each([
    [-1234567.89, '-1,234,567.89'],
    [-0.5, '-0.50'],
    [-0, '0.00'],
  ])('states the negative %s with exactly one sign, as %s', (value, expected) => {
    const out = centUsd(value);
    expect(out).toBe(expected);
    expect(out.startsWith('--')).toBe(false);
  });
});
