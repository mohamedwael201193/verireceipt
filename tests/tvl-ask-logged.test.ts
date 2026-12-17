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
  recordRequestCompletion('/v1/tvl', 200, 12, { query: { protocol: 'pickle-finance' }, receiptId: 'rcpt_ABCDEFGHIJKLMNOPQRSTUVWXY' });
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

it('logs only a plain bounded protocol name on a refusal, and never any other caller text', () => {
  // THE INTENT IS UNCHANGED AND THE RULE MOVED (2026-12-17, reviewer finding 1 + the parent's ruling): a refusal line
  // must never become a dumping ground for whatever a caller put in the query. What changed is that a plain protocol
  // name IS now recorded on a refusal too, because an ask that resolved and then failed upstream recorded nothing at
  // all, and that is the case this instrument exists for. So the lock is the value's own bound, not the outcome:
  // printable ASCII, 1 to 64 characters, and nothing else from the request - never the query string, the body or the
  // headers. These are the live shapes: the 200 refusal with a receipt (19:24Z probe of not-a-real-protocol-zzz), the
  // same with no receipt, and the 422.
  recordRequestCompletion('/v1/tvl', 200, 5, { query: { protocol: 'not-a-real-protocol-zzz' }, receiptId: 'rcpt_ABCDEFGHIJKLMNOPQRSTUVWXY', reasonCode: 'PROTOCOL_NOT_FOUND' });
  recordRequestCompletion('/v1/tvl', 200, 5, { query: { protocol: 'not-a-real-protocol-zzz' }, reasonCode: 'PROTOCOL_NOT_FOUND' });
  recordRequestCompletion('/v1/tvl', 422, 5, { query: { protocol: 'not-a-real-protocol-zzz' }, errorCode: 'PROTOCOL_NOT_FOUND' });
  // A name that is not plain - a script tag, and a value past the bound - is never recorded as text.
  recordRequestCompletion('/v1/tvl', 200, 5, { query: { protocol: '<script>Secret-Zq31337</script>' }, reasonCode: 'PROTOCOL_NOT_FOUND' });
  recordRequestCompletion('/v1/tvl', 200, 5, { query: { protocol: 'a'.repeat(65) }, reasonCode: 'PROTOCOL_NOT_FOUND' });
  const all = lines.join('\n');
  expect(all).not.toContain('script');
  expect(all).not.toContain('Secret');
  expect(all).not.toContain('a'.repeat(65));
  // The plain name is recorded, and the rest of the request still is not.
  expect(parsed().filter((o) => o.event === 'request_complete').map((o) => o.protocol)).toEqual(['not-a-real-protocol-zzz', 'not-a-real-protocol-zzz', 'not-a-real-protocol-zzz', undefined, undefined]);
  expect(all).not.toContain('rcpt_ABCDEFGHIJKLMNOPQRSTUVWXY');
});

it('logs it on a 200 that carries a receipt and no reason code, which is what a served answer looks like', () => {
  recordRequestCompletion('/v1/tvl', 200, 9, { query: { protocol: 'pickle-finance' }, receiptId: 'rcpt_ABCDEFGHIJKLMNOPQRSTUVWXY' });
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
