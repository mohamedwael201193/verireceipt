// The receipt's transfer-fee formula prints the gwei value in plain decimals, not exponent form (2026-12-15).
// A sub-1e-6 gwei value serialises as 1.7e-8, which is the same number but a value a reader has to decode, and the
// formula is the line that says where transfer_fee_usd came from. The JSON field is untouched: only the text.
//
// This is the assertion the plain-decimal commit was missing. Put `${gasPriceGwei}` back in the formula and this test
// fails on "1.7e-8 gwei x 21,000 gas" instead of the plain expansion.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const saveReceipt = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../src/core/storage', async (orig) => ({ ...(await orig<Record<string, unknown>>()), saveReceipt }));

import { handleGasPrice } from '../src/handlers/gasPrice';
import { CHAIN_RPCS } from '../src/config/chains';

/** Ethereum's own legs agreeing on 17 wei, with a Coinbase ETH-USD spot so the formula exists at all. */
function stub(weiHex: string) {
  const legs = (CHAIN_RPCS as Record<string, string[]>).ethereum;
  return (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes('api.coinbase.com')) return new Response(JSON.stringify({ data: { amount: '2500.00' } }));
    if (legs.some((r) => u.startsWith(r))) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: weiHex }));
    return new Response('{}', { status: 503 });
  }) as unknown as typeof fetch;
}

beforeEach(() => { saveReceipt.mockClear(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('writes the gwei value in plain decimals in the receipt formula', async () => {
  vi.stubGlobal('fetch', stub('0x11'));
  const out = (await handleGasPrice({ chain: 'ethereum' })) as Record<string, unknown>;
  // The field is the same value in exponent form; this test is about the text, so it asserts the text.
  expect(out.gas_price_gwei).toBe(1.7e-8);
  const doc = saveReceipt.mock.calls.at(-1)?.[0] as { gas_token_spot?: { formula?: string } } | undefined;
  const formula = doc?.gas_token_spot?.formula ?? '';
  expect(formula).toContain('0.000000017 gwei x 21,000 gas');
  expect(formula).not.toContain('1.7e-8');
});

it('leaves a value that already prints plainly unchanged', async () => {
  vi.stubGlobal('fetch', stub('0x59682f00')); // 1.5 gwei
  await handleGasPrice({ chain: 'ethereum' });
  const doc = saveReceipt.mock.calls.at(-1)?.[0] as { gas_token_spot?: { formula?: string } } | undefined;
  expect(doc?.gas_token_spot?.formula ?? '').toContain('1.5 gwei x 21,000 gas');
});
