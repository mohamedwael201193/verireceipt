// The answer sentence a written reference would take: the figure to the CENT, with thousands separators and one
// sign. A suite that never tried a negative number is how "--1,234,567.89" got through the first version of this,
// so the negative cases are the point of this file, not an afterthought.
import { describe, expect, it } from 'vitest';
import { centUsd, formatAnswer } from '../src/handlers/tvl';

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

// THE CURRENCY MARKER ON A RENDERED SENTENCE (parent, 19 Dec 11:32Z). centUsd is asserted above; usdLabel is the only
// branch of the delta nothing would catch if it broke, so it is asserted through the sentence it produces rather than
// in isolation. The sign sits OUTSIDE the marker: a negative reads -$1,234.56, never $-1,234.56.
describe('the rendered sentence carries one currency marker, signed outside it', () => {
  const sentence = (value: number) => formatAnswer('Example', value, 'example-slug', '2026-12-19T11:00:00.000Z');
  it.each([
    [1234.56, '$1,234.56'],
    [-1234.56, '-$1,234.56'],
    [-0.5, '-$0.50'],
    [-0, '$0.00'],
    [0, '$0.00'],
  ])('renders %s as %s', (value, expected) => {
    const text = sentence(value);
    expect(text).toContain(`total value locked (TVL) is ${expected},`);
    // Never two markers, and never a marker inside the sign.
    expect(text).not.toContain('USD');
    expect(text).not.toContain('$-');
  });
});
