// The drawn and validation shapes write the quarter year-first ("2026-Q3"), which returned 400 INVALID_PERIOD while the
// same period written "Q3 2026" already answered. A quarter is a period whichever end the year is written on.
import { describe, expect, it } from 'vitest';
import { normalizeCompactPeriod } from '../src/handlers/filings';

describe('quarter spellings fold to one period', () => {
  it.each([
    ['2026-Q3', 'Q3 2026'],
    ['2026Q3', 'Q3 2026'],
    ['2026-q3', 'Q3 2026'],
    ['2026_q3', 'Q3 2026'],
    ['3Q2026', 'Q3 2026'],
    ['2026-Q3 (2026-07-01 to 2026-09-30)', 'Q3 2026'],
    ['Q3 2026', 'Q3 2026'],
    ['calendar Q3 2026', 'calendar Q3 2026'],
  ])('%s folds to %s', (input, expected) => {
    expect(normalizeCompactPeriod(input)).toBe(expected);
  });

  it('does not fold something that is not a quarter', () => {
    expect(normalizeCompactPeriod('2026-Q5')).toBe('2026-Q5');
    expect(normalizeCompactPeriod('2026-Q3-extra')).toBe('2026-Q3-extra');
  });
});
