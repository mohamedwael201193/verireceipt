// One precision rule for every chain (2026-12-15): eth_gasPrice is an exact integer number of wei and one gwei is
// 1e9 wei, so wei / 1e9 is an exact multiple of 1e-9 and nine decimals represents every possible gas price on every
// chain with no rounding. The old rule rounded mainnet to 6dp (1000 wei of resolution), which made gnosis's 17 wei and
// sepolia's 19 wei unrepresentable. Base's live value ranged 0.006001294 to 0.006043921 in the diagnosis
// agent's 2026-12-15 sample, so printing 0.006 is 2.1 to 73 bps low across that range; the fixture below is 2.14.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const saveReceipt = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../src/core/storage', async (orig) => ({ ...(await orig<Record<string, unknown>>()), saveReceipt }));

import { handleGasPrice } from '../src/handlers/gasPrice';
import { CHAIN_RPCS } from '../src/config/chains';

/** The chain's own keyless legs, all agreeing on the given wei value. */
function quorum(chain: string, weiHex: string) {
  const legs = (CHAIN_RPCS as Record<string, string[]>)[chain];
  return (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes('api.coinbase.com')) return new Response(JSON.stringify({ data: { amount: '2500.00' } }));
    if (legs.some((r) => u.startsWith(r))) {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: weiHex }));
    }
    return new Response('{}', { status: 503 });
  }) as unknown as typeof fetch;
}

beforeEach(() => { saveReceipt.mockClear(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('every chain uses the same nine-decimal rule', () => {
  it('serves base at its exact wei instead of the 6dp 0.006', async () => {
    // 0x5b9286 is 6,001,286 wei = 0.006001286 gwei: the 6dp rule printed 0.006, which is 2.14 bps low here.
    vi.stubGlobal('fetch', quorum('base', '0x5b9286'));
    const out = (await handleGasPrice({ chain: 'base' })) as Record<string, unknown>;
    expect(out.gas_price_gwei).toBe(0.006001286);
  });

  it('leaves an ethereum value that already fits six decimals byte-identical', async () => {
    // 1,500,000,000 wei = 1.5 gwei: the same number under both rules, so ethereum cannot move.
    vi.stubGlobal('fetch', quorum('ethereum', '0x59682f00'));
    const out = (await handleGasPrice({ chain: 'ethereum' })) as Record<string, unknown>;
    expect(out.gas_price_gwei).toBe(1.5);
  });
});
