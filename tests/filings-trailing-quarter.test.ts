// REGULATORY_FILING (filings): "quarter ended <date>" resolves to the three months ENDING ON that date.
//
// Why this exists: the node asks questions like "quarter ended March 30, 2024". 2024-03-30 was a Saturday with
// 2024-03-31 the Sunday, and 2024-06-29 and 2024-12-28 are Saturdays too - those are 52/53-week fiscal quarter
// ends (Apple's fiscal Q2 2024 ended exactly on 2024-03-30), not malformed calendar quarters. Refusing them
// refused a real question, and snapping them to the calendar quarter would have answered a different period for
// exactly the class of filer asking.
//
// The exact calendar ends stay byte-identical: for those the three months ending on the date ARE the calendar
// quarter, so the label is still the caller's own text and the boundaries are unchanged.
import { describe, expect, it } from "vitest";
import { ApiError } from "../src/core/errors";
import { parsePeriod } from "../src/handlers/filings";

const resolved = (text: string) => {
  const p = parsePeriod(text);
  return { start: p.start, end: p.end, label: p.label };
};

function expectError(text: string, code: string) {
  try { parsePeriod(text); } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code} for ${text}`);
}

describe("exact calendar quarter ends are unchanged", () => {
  it.each([
    ['quarter ending 2021-03-31', '2021-01-01', '2021-03-31'],
    ['quarter ended 2021-06-30', '2021-04-01', '2021-06-30'],
    ['the quarter ending 2021-09-30', '2021-07-01', '2021-09-30'],
    ['for the quarter ended 2021-12-31', '2021-10-01', '2021-12-31'],
    ['calendar quarter ending March 31, 2020', '2020-01-01', '2020-03-31'],
    ['quarter ending 30 June 2020', '2020-04-01', '2020-06-30'],
    ['quarter ending June 30th, 2014', '2014-04-01', '2014-06-30'],
    ['quarter ended 31st December 2013', '2013-10-01', '2013-12-31'],
  ])('%s keeps its boundaries and its label', (text, start, end) => {
    // The label is the caller's own text, exactly as before this change: no sentence moved for these requests.
    expect(resolved(text)).toEqual({ start, end, label: text.trim() });
  });
});

describe("a quarter end that is not a calendar quarter end", () => {
  it.each([
    // [phrase, expected start, expected end] - the window ends where the caller said it ends, and starts on the
    // first day of the month two months before that end month.
    ['quarter ended March 30, 2024', '2024-01-01', '2024-03-30'],
    ['quarter ended 2024-03-30', '2024-01-01', '2024-03-30'],
    ['quarter ended December 28, 2024', '2024-10-01', '2024-12-28'],
    ['quarter ended June 29, 2024', '2024-04-01', '2024-06-29'],
    ['quarter ending Mar 29, 2024', '2024-01-01', '2024-03-29'],
    ['quarter ended April 1, 2024', '2024-02-01', '2024-04-01'],
    ['quarter ended Jul 1, 2024', '2024-05-01', '2024-07-01'],
    ['quarter ended Sep 29, 2024', '2024-07-01', '2024-09-29'],
    ['quarter ended Oct 1, 2024', '2024-08-01', '2024-10-01'],
    ['quarter ended Dec 30, 2024', '2024-10-01', '2024-12-30'],
    ['quarter ended Jan 1, 2025', '2024-11-01', '2025-01-01'],
    ['quarter ended 2024-03-28', '2024-01-01', '2024-03-28'],
    ['quarter ended 2024-03-25', '2024-01-01', '2024-03-25'],
    ['quarter ended May 15, 2024', '2024-03-01', '2024-05-15'],
    ['quarter ended 2024-08-01', '2024-06-01', '2024-08-01'],
    ['quarter ending 2024-02-29', '2023-12-01', '2024-02-29'],
    ['quarter ending April 30, 2024', '2024-02-01', '2024-04-30'],
  ])('%s resolves to its own trailing three months', (text, start, end) => {
    const p = resolved(text);
    expect({ start: p.start, end: p.end }).toEqual({ start, end });
  });

  it("prints both resolved dates in the label, so the reader can see which window was read", () => {
    const p = resolved('quarter ended March 30, 2024');
    expect(p.label).toContain('2024-01-01..2024-03-30');
    expect(p.label).toContain('quarter ended March 30, 2024');
    // The label travels into the answer sentence the caller reads.
    expect(p.label).not.toBe('quarter ended March 30, 2024');
  });

  it("never snaps a fiscal quarter end onto the calendar quarter it sits beside", () => {
    expect(resolved('quarter ended March 30, 2024').end).toBe('2024-03-30');
    expect(resolved('quarter ended March 30, 2024').end).not.toBe('2024-03-31');
    expect(resolved('quarter ended December 28, 2024').end).not.toBe('2024-12-31');
    expect(resolved('quarter ended June 29, 2024').end).not.toBe('2024-06-30');
  });
});

describe("what is still refused", () => {
  it.each([
    'quarter ending 2024-06-31', 'quarter ending 2024-09-31', 'quarter ending 2024-3-31',
    'quarter ending 03/31/2024', 'quarter ending March 31', 'quarter ending 30 September',
    'quarter ending March 31th, 2024', 'quarter ending 30st June 2024', 'quarter ending June 30nd 2024',
    'quarter ending constructor 31, 2024', 'quarter ending 1992-12-31', 'quarter ending 2027-03-31',
    'quarter ending 2024-06-30 or 2024-09-30', 'quarter ending 2024-06-30 excluding amendments',
    'the two quarters ending 2024-06-30', 'quarter starting 2024-04-01',
  ])('%s is still a malformed period', (text) => {
    expectError(text, 'INVALID_PERIOD');
  });

  it.each([
    'fiscal quarter ending 2024-06-30',
    'for the fiscal quarter ended September 30, 2024',
    'FY 2024 quarter ending 2024-12-31',
  ])('fiscal wording still fails earlier: %s', (text) => {
    expectError(text, 'FISCAL_PERIOD_UNSUPPORTED');
  });
});
