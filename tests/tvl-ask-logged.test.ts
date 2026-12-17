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

it('logs the protocol string on the completion line of a SERVED TVL answer', () => {
  recordRequestArrival('/v1/tvl', { protocol: 'pickle-finance' });
  // 2026-12-17: the value logged is the name the RESOLVER matched, taken from the answer class, never the query text.
  recordRequestCompletion('/v1/tvl', 200, 12, { query: { protocol: 'pickle-finance' }, receiptId: 'rcpt_ABCDEFGHIJKLMNOPQRSTUVWXY',
    answerClass: { tvl_ask_match: 'tracked', tvl_tracked_name: 'pickle-finance', tvl_ask_sha12: '0123456789ab', tvl_resolution: 'resolved' } });
  const rows = parsed();
  const start = rows.find((o) => o.event === 'request_start');
  const done = rows.find((o) => o.event === 'request_complete');
  // A served answer is the case this field exists for: a 200 against a protocol nobody asked about is the failure it
  // makes auditable. The arrival line carries the shape only, as every other route does.
  expect(done.protocol).toBe('pickle-finance');
  expect(start.protocol).toBeUndefined();
  // The existing shape fields are untouched: the value is added, nothing is replaced.
  expect(start.param_keys).toEqual(['protocol']);
  expect(done.param_keys).toEqual(['protocol']);
  expect(done.request_shape).toMatchObject({ param_count: 1 });
});

it('never logs the protocol string on a refusal - including the 200 refusal this service actually serves', () => {
  // The live shape, taken from the 19:24Z probe of not-a-real-protocol-zzz: HTTP 200, data_status
  // protocol_not_resolved, reason_code PROTOCOL_NOT_FOUND - and a receipt in the body, which is why the receipt test
  // alone is not what excludes a refusal. The reason code is the lock that holds; the receipt requirement is the
  // convenience, and the receipt id does not survive extraction into the log details anyway. This case passes a receipt
  // id deliberately, so only the reason-code lock can keep the value out.
  recordRequestCompletion('/v1/tvl', 200, 5, { query: { protocol: 'Secret-Protocol-Zq31337 Polygon' }, receiptId: 'rcpt_ABCDEFGHIJKLMNOPQRSTUVWXY', reasonCode: 'PROTOCOL_NOT_FOUND' });
  // And a refusal that reaches the log with no receipt id at all.
  recordRequestCompletion('/v1/tvl', 200, 5, { query: { protocol: 'Secret-Protocol-Zq31337 Polygon' }, reasonCode: 'PROTOCOL_NOT_FOUND' });
  // And the 422 shape the policy test uses.
  recordRequestCompletion('/v1/tvl', 422, 5, { query: { protocol: 'Secret-Protocol-Zq31337 Polygon' }, errorCode: 'PROTOCOL_NOT_FOUND' });
  const all = lines.join('\n');
  for (const bad of ['Secret', 'Zq31337', 'Polygon']) expect(all).not.toContain(bad);
  expect(parsed().every((o) => o.protocol === undefined)).toBe(true);
});

it('logs it on a 200 that carries a receipt and no reason code, which is what a served answer looks like', () => {
  recordRequestCompletion('/v1/tvl', 200, 9, { query: { protocol: 'pickle-finance' }, receiptId: 'rcpt_ABCDEFGHIJKLMNOPQRSTUVWXY',
    answerClass: { tvl_ask_match: 'tracked', tvl_tracked_name: 'pickle-finance', tvl_ask_sha12: '0123456789ab', tvl_resolution: 'resolved' } });
  expect(parsed().find((o) => o.event === 'request_complete').protocol).toBe('pickle-finance');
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
