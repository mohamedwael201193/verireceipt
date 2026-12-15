// The completion line must say WHICH CHAIN WE SERVED, not what the caller typed (2026-12-15).
//
// The epoch-197 ask logged input_enums {"chain":"other"} while the receipt named https://arbitrum.drpc.org: the judge's
// chain string was not one of the canonical names, and safeRequestEnums buckets anything else to "other". So the field
// was present, looked populated, and could not answer the question it exists for - the same shape as every other defect
// fixed today. resolved_chain carries the chain the handler resolved, which is our own value.
//
// Both tests go through the real route with buildServer and read the completion row the server itself writes, because a
// hand-built details object would prove only that recordRequestCompletion echoes what it is given.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'vr-gas-served-chain-'));
process.env.SQLITE_PATH = join(dir, 'receipts.sqlite');
delete process.env.DATABASE_URL;

import { buildServer } from '../src/server';
import { closeStorage, initStorage } from '../src/core/storage';
import { resetRequestMetricsForTests } from '../src/core/requestMetrics';

let app: ReturnType<typeof buildServer>;
beforeAll(async () => { await initStorage(); app = buildServer(); });
beforeEach(() => { resetRequestMetricsForTests(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
afterAll(async () => { await app.close(); await closeStorage(); rmSync(dir, { recursive: true, force: true }); });

/** Every JSON-RPC leg agrees on one price and one height, so the quorum resolves; coinbase answers the USD spot. */
function stubLegs() {
  vi.stubGlobal('fetch', async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes('api.coinbase.com')) return new Response(JSON.stringify({ data: { base: 'ETH', currency: 'USD', amount: '3000' } }));
    const body = JSON.parse(init?.body ?? '{}') as { id?: number; method?: string };
    if (body.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x1000' }));
    if (body.method === 'eth_gasPrice') return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x131c940' }));
    throw new Error(`unexpected method ${body.method}`);
  });
}

function rowFor(lines: string[], event: 'request_start' | 'request_complete', path: string): Record<string, any> {
  const rows = lines.map((l) => JSON.parse(l)).filter((o) => o.event === event && o.path === path);
  expect(rows).toHaveLength(1);
  return rows[0];
}

describe('the gas completion line names the chain we served', () => {
  it('logs the resolved chain when the caller spelled it in a way the closed list buckets to "other"', async () => {
    stubLegs();
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'info').mockImplementation((m: unknown) => { lines.push(String(m)); });
    // "gnosis chain" is an alias, not a canonical name: the input bucketing cannot see it, the handler can.
    const res = await app.inject({ method: 'GET', url: '/v1/gas-price?chain=gnosis%20chain' });
    spy.mockRestore();
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.gas_price_gwei).toBeCloseTo(0.02004, 9);
    // The gap this closes, asserted rather than described: the arrival line's input enum cannot name the chain...
    expect(rowFor(lines, 'request_start', '/v1/gas-price').input_enums).toEqual({ chain: 'other' });
    // ...and the completion line's new field can.
    const row = rowFor(lines, 'request_complete', '/v1/gas-price');
    expect(row.resolved_chain).toBe('gnosis');
    // The caller's raw string is not logged anywhere: bucketing exists so untrusted text stays out.
    expect(lines.join('\n')).not.toContain('gnosis chain');
  });

  it('logs the absence, not a guess, when the ask never resolved a chain', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'info').mockImplementation((m: unknown) => { lines.push(String(m)); });
    const res = await app.inject({ method: 'GET', url: '/v1/gas-price?chain=not-a-real-chain' });
    spy.mockRestore();
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.reason_code).toBe('CHAIN_NOT_SERVED');
    expect(rowFor(lines, 'request_start', '/v1/gas-price').input_enums).toEqual({ chain: 'other' });
    const row = rowFor(lines, 'request_complete', '/v1/gas-price');
    // Absent, not "other", not a guess: nothing resolved, so there is nothing to name.
    expect(row).not.toHaveProperty('resolved_chain');
    expect(lines.join('\n')).not.toContain('not-a-real-chain');
  });
});

// The mapping rule itself, driven directly: the field is written POST-VALIDATION, so a value outside the closed set
// becomes "other" instead of passing through. This test proves the mapping and nothing else - the two tests above prove
// the wiring, through the real route, and that is where the confidence in the field comes from.
describe('the resolved chain is written post-validation', () => {
  it('maps a value outside the closed set to "other" rather than passing it through', async () => {
    const { recordRequestCompletion } = await import('../src/core/requestMetrics');
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'info').mockImplementation((m: unknown) => { lines.push(String(m)); });
    recordRequestCompletion('/v1/gas-price', 200, 5, { query: { chain: 'x' }, resolvedChain: 'NotAChain-We-Typed' });
    spy.mockRestore();
    const row = lines.map((l) => JSON.parse(l)).find((o) => o.event === 'request_complete');
    expect(row.resolved_chain).toBe('other');
    expect(JSON.stringify(row)).not.toContain('NotAChain');
  });

  // The guard lives inside the recorder, not at the call site, so a second caller that drives raw text straight in is
  // still contained. These are the values that would escape if the check moved to the handler.
  it('contains raw text driven straight into the recorder, because the guard is in the recorder', async () => {
    const { recordRequestCompletion } = await import('../src/core/requestMetrics');
    const cases: [string, string][] = [['gnosis chain', 'other'], ['GNOSIS', 'other'], ['  arbitrum  ', 'other'], ['not-a-real-chain', 'other'], ['gnosis', 'gnosis'], ['arbitrum', 'arbitrum']];
    for (const [input, expected] of cases) {
      const lines: string[] = [];
      const spy = vi.spyOn(console, 'info').mockImplementation((m: unknown) => { lines.push(String(m)); });
      recordRequestCompletion('/v1/gas-price', 200, 5, { query: { chain: input }, resolvedChain: input });
      spy.mockRestore();
      const row = lines.map((l) => JSON.parse(l)).find((o) => o.event === 'request_complete');
      expect(row.resolved_chain, `${JSON.stringify(input)} must resolve to ${expected}`).toBe(expected);
      // Only the contained cases can leak: a passing value is the closed name itself.
      if (expected === 'other') expect(JSON.stringify(row)).not.toContain(input.trim());
    }
  });
});
