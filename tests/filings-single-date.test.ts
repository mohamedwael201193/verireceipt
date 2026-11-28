// A lone ISO date in `period` is a one-day inclusive range. The handler tests replay the recorded
// EDGAR submissions body used by the other period tests; no network is used.
import { it, expect, vi, afterEach } from 'vitest';
import { parsePeriod, handleFilings, __seedTickersCacheForTests, __clearTickersCacheForTests } from '../src/handlers/filings';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); __clearTickersCacheForTests(); });
const freeze = () => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-24T04:00:00Z')); };
const RAW = readFileSync(join(__dirname, 'fixtures/corporate-registry/edgar-submissions-apple.json'), 'utf8');
function setup() {
  freeze();
  vi.stubEnv('SEC_USER_AGENT', 'recorded-body-replay-no-network');
  __seedTickersCacheForTests({ '0': { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' } });
  return { fetchImpl: vi.fn(async () => new Response(RAW)), saveReceiptImpl: vi.fn(async () => {}) };
}

it('parsePeriod: a lone date is start == end, trimmed, with a disclosing label', () => {
  freeze();
  expect(parsePeriod('2026-03-31')).toEqual({ start: '2026-03-31', end: '2026-03-31', label: '2026-03-31 (filed on that exact date 2026-03-31)' });
  expect(parsePeriod(' 2026-03-31 ')).toEqual({ start: '2026-03-31', end: '2026-03-31', label: '2026-03-31 (filed on that exact date 2026-03-31)' });
  expect(parsePeriod('2024-02-29').start).toBe('2024-02-29');
});

it.each(['2026-02-30', '2026-13-01', '2026-00-10', '2025-02-29', '2026-3-31', '2026-03-31x'])('%s is still INVALID_PERIOD', (text) => {
  freeze();
  expect(() => parsePeriod(text)).toThrow(/Unparseable period/);
  try { parsePeriod(text); } catch (e) { expect((e as { code: string }).code).toBe('INVALID_PERIOD'); expect((e as { status: number }).status).toBe(400); }
});

it('other period grammar is unchanged', () => {
  freeze();
  expect(parsePeriod('quarter ending 2026-03-31')).toMatchObject({ start: '2026-01-01', end: '2026-03-31' });
  expect(parsePeriod('2026-03-01..2026-03-31')).toEqual({ start: '2026-03-01', end: '2026-03-31', label: '2026-03-01..2026-03-31' });
  expect(parsePeriod('2026')).toEqual({ start: '2026-01-01', end: '2026-12-31', label: '2026' });
});

it.each([{}, { form_type: '10-K' }, { form_type: '8-K' }])('handler: a lone date equals the one-day range for %j', async (extra) => {
  const deps = setup();
  const day = '2026-11-09';
  const single = await handleFilings({ entity: 'AAPL', period: day, ...extra }, deps);
  const range = await handleFilings({ entity: 'AAPL', period: `${day}..${day}`, ...extra }, deps);
  for (const k of ['filing_count', 'filings', 'urls', 'filings_detail', 'by_type', 'latest_filing', 'form_type']) expect(single[k], k).toEqual(range[k]);
  expect(single.verdict).toBe(range.verdict);
  expect(single.answer).toContain(`${day} (filed on that exact date ${day})`);
  expect(range.answer).not.toContain('filed on that exact date');
  if (!('form_type' in extra)) expect(single.filing_count).toBe(2);
  if ((extra as { form_type?: string }).form_type === '8-K') expect(single.filing_count).toBe(1);
  if ((extra as { form_type?: string }).form_type === '10-K') expect(single.filing_count).toBe(0);
});

it('handler: a date with a 10-K filing returns it and the disclosure reaches the answer', async () => {
  const deps = setup();
  const out = await handleFilings({ entity: 'AAPL', period: '2026-11-03', form_type: '10-K' }, deps);
  expect(out.filing_count).toBe(1);
  expect(out.answer).toContain('2026-11-03 (filed on that exact date 2026-11-03)');
  expect((out.urls as string[]).length).toBe(1);
});

it('handler: an invalid lone date is refused before any read', async () => {
  const deps = setup();
  await expect(handleFilings({ entity: 'AAPL', period: '2026-02-30', form_type: '10-K' }, deps)).rejects.toMatchObject({ status: 400, code: 'INVALID_PERIOD' });
  expect(deps.fetchImpl).not.toHaveBeenCalled();
});
