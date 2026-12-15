// The TVL ask is logged verbatim (2026-12-15): without the protocol string a resolution cannot be audited, because
// the log recorded that an ask arrived and what it resolved to, never what was asked. One route only - every other
// route keeps logging the shape of its input and never the value.
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { recordRequestArrival, recordRequestCompletion } from '../src/core/requestMetrics';

let lines: string[];
beforeEach(() => {
  lines = [];
  vi.spyOn(console, 'info').mockImplementation((m: unknown) => { lines.push(String(m)); });
});
afterEach(() => vi.restoreAllMocks());
const parsed = () => lines.map((l) => JSON.parse(l));

it('logs the protocol string on both TVL log lines', () => {
  recordRequestArrival('/v1/tvl', { protocol: 'pickle-finance' });
  recordRequestCompletion('/v1/tvl', 200, 12, { query: { protocol: 'pickle-finance' }, receiptId: 'rcpt_ABCDEFGHIJKLMNOPQRSTUVWXY' });
  const rows = parsed();
  const start = rows.find((o) => o.event === 'request_start');
  const done = rows.find((o) => o.event === 'request_complete');
  expect(start.protocol).toBe('pickle-finance');
  expect(done.protocol).toBe('pickle-finance');
  // The existing shape fields are untouched: the value is added, nothing is replaced.
  expect(start.param_keys).toEqual(['protocol']);
  expect(done.param_keys).toEqual(['protocol']);
  expect(done.request_shape).toMatchObject({ param_count: 1 });
});

it('adds no value to any other route, and nothing at all when the ask has no protocol', () => {
  recordRequestArrival('/v1/dns', { name: 'example.com' });
  recordRequestCompletion('/v1/dns', 200, 5, { query: { name: 'example.com' } });
  recordRequestArrival('/v1/tvl', { chain: 'ethereum' });
  recordRequestCompletion('/v1/tvl', 200, 5, { query: {} });
  const all = lines.join('\n');
  expect(all).not.toContain('example.com');
  expect(parsed().every((o) => !('protocol' in o))).toBe(true);
});
