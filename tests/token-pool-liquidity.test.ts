// Token-side pool liquidity branch of /v1/tvl (GeckoTerminal). The fixture is the real
// unedited response captured 2026-11-28 for USDC on base; fetch is stubbed with it, never the network.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';

const SCRATCH_DIR = mkdtempSync(join(tmpdir(), 'token-pool-liq-'));
process.env.SQLITE_PATH = join(SCRATCH_DIR, 'verireceipt.sqlite');
mkdirSync(SCRATCH_DIR, { recursive: true });
afterAll(() => { rmSync(SCRATCH_DIR, { recursive: true, force: true }); });

import { ApiError } from '../src/core/errors';
import { sha256Hex } from '../src/core/receipt';
import { getReceiptEvidence } from '../src/core/storage';
import { getUpstreamsSnapshot, recordUpstreamOkFromReceipt, resetUpstreamsForTests } from '../src/core/upstreams';
import { __clearTvlCachesForTests, __seedTvlCachesForTests, __setTvlListsCacheDirForTests, __setTvlSeedEnabledForTests, __setTvlSeedPathForTests, handleTvl } from '../src/handlers/tvl';
import { resetTokenLiquidityForTests, tokenLiquidityRequest, TOKEN_LIQUIDITY_SENTENCE } from '../src/handlers/tokenPoolLiquidity';

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const RAW = readFileSync(join(__dirname, 'fixtures/geckoterminal-base-usdc-token-top-pools-20261128.json'), 'utf8');
const URL_BASE = `https://api.geckoterminal.com/api/v2/networks/base/tokens/${USDC.toLowerCase()}?include=top_pools`;
const SEED = JSON.parse(readFileSync(resolve(process.cwd(), 'src/handlers/tvl-protocols-seed.json'), 'utf8'));
const QUERY = `For the token at contract ${USDC} on base, how deep is its own trading liquidity in DEX pools (e.g. Uniswap)? Give this token's pool liquidity in USD.`;

let calls: { url: string; accept: string }[] = [];
let logs: string[] = [];
function stub(respond: () => Response | Promise<Response>): void {
  calls = [];
  vi.stubGlobal('fetch', async (url: unknown, init?: { headers?: Record<string, string> }) => {
    calls.push({ url: String(url), accept: String(init?.headers?.accept) });
    return respond();
  });
}
async function answered(p: Promise<unknown>): Promise<any> {
  const out = await p as any;
  expect(out.measured).toBe(false);
  expect(out.token_liquidity_usd).toBeNull();
  expect(out.tvl_usd).toBeNull();
  expect(out.top_pool).toBeNull();
  expect(out.verdict).toBe('unverified');
  expect(out.confidence).toBe(0);
  expect(out.receipt_stored).toBe(false);
  expect(out).not.toHaveProperty('status');
  return out;
}
async function code(p: Promise<unknown>): Promise<ApiError> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(ApiError); return e as ApiError; }
  throw new Error('expected a refusal');
}

beforeEach(() => {
  resetTokenLiquidityForTests();
  resetUpstreamsForTests();
  logs = [];
  for (const m of ['info', 'log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
  __clearTvlCachesForTests();
  __setTvlListsCacheDirForTests(SCRATCH_DIR);
  __setTvlSeedEnabledForTests(false);
  __setTvlSeedPathForTests(null);
  __seedTvlCachesForTests(SEED.protocols, SEED.chains);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('request shape', () => {
  it('needs exactly one address and exactly one supported chain', () => {
    expect(tokenLiquidityRequest(QUERY)).toEqual({ address: USDC.toLowerCase(), chain: 'base', network: 'base' });
    expect(tokenLiquidityRequest(`${USDC} on Ethereum mainnet`)?.network).toBe('eth');
    expect(tokenLiquidityRequest(`${USDC} polygon`)?.network).toBe('polygon_pos');
    expect(tokenLiquidityRequest(`${USDC} on BNB`)?.network).toBe('bsc');
    expect(tokenLiquidityRequest(`${USDC} avalanche`)?.network).toBe('avax');
    expect(tokenLiquidityRequest(`${USDC} ${USDC} on base`)).toBeNull();
    expect(tokenLiquidityRequest(`${USDC} on solana`)).toBeNull();
    expect(tokenLiquidityRequest(`${USDC} on base and ethereum`)).toBeNull();
    expect(tokenLiquidityRequest(`${USDC}`)).toBeNull();
    expect(tokenLiquidityRequest('aave v3 on ethereum')).toBeNull();
    expect(tokenLiquidityRequest(`${USDC}ab on base`)).toBeNull();
    expect(tokenLiquidityRequest('the token at 0x8335...913 on base')).toBeNull();
  });

  it.each([
    `how much liquidity does the token ${USDC} have on base`,
    `can you check the liquidity of ${USDC} on base`,
    `look up the liquidity of ${USDC} on base`,
    `i want to know the liquidity of ${USDC} on base`,
    `i would like the liquidity of ${USDC} on base`,
    `the token at address ${USDC} deployed on base`,
    `do you have any liquidity about ${USDC} on base`,
    `${USDC} on Base`,
  ])('natural phrasing is answered: %s', (q) => {
    expect(tokenLiquidityRequest(q)?.network).toBe('base');
  });

  it.each([['avax', 'avax'], ['arb', 'arbitrum'], ['op', 'optimism'], ['matic', 'polygon_pos'], ['binance', 'bsc'], ['binance smart chain', 'bsc'], ['eth mainnet', 'eth']])('chain alias %s maps to %s', (alias, net) => {
    expect(tokenLiquidityRequest(`liquidity of ${USDC} on ${alias}`)?.network).toBe(net);
  });

  it.each([
    `the USDC token at ${USDC} on base`,
    `aave-v3 ${USDC} on base`,
    `uniswap ${USDC} on base`,
    `how much liquidity does USDC have, ${USDC} on base`,
  ])('tickers and protocol names outside parentheses are refused: %s', (q) => {
    expect(tokenLiquidityRequest(q)).toBeNull();
  });

  it('the address must be the only non-chain, non-filler token', () => {
    expect(tokenLiquidityRequest(`aave-v3 ${USDC} on base`)).toBeNull();
    expect(tokenLiquidityRequest(`Uniswap pool liquidity of ${USDC} on base`)).toBeNull();
    expect(tokenLiquidityRequest(`${USDC} on base lido`)).toBeNull();
    expect(tokenLiquidityRequest(`how deep is the liquidity of ${USDC} on base (e.g. Uniswap)?`)?.network).toBe('base');
    expect(tokenLiquidityRequest(`${USDC} on base`)?.network).toBe('base');
    expect(tokenLiquidityRequest(`Give this token's pool liquidity in USD for ${USDC} on Arbitrum One`)?.network).toBe('arbitrum');
  });
});

describe('answer from the real fixture', () => {
  it('returns token-side liquidity, top pool, price and a receipt over the exact body', async () => {
    stub(() => new Response(RAW, { status: 200 }));
    const out: any = await handleTvl({ protocol: QUERY });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ url: URL_BASE, accept: 'application/json;version=20230302' });
    expect(out.token_address).toBe(USDC.toLowerCase());
    expect(out.chain).toBe('base');
    expect(out.symbol).toBe('USDC');
    expect(out.token_liquidity_usd).toBe(101270596.23);
    expect(out.top_pool).toEqual({ name: 'WETH / USDC 0.3%', address: '0x6c561b446416e1a00e8e93e221854d6ea4171372', dex: 'uniswap-v3-base', reserve_in_usd: 93936878.15 });
    expect(out.price_usd).toBe(0.9951020055);
    expect(out.source_url).toBe(URL_BASE);
    expect(out.liquidity_scope).toBe(TOKEN_LIQUIDITY_SENTENCE);
    expect(out.tvl_usd).toBe(101270596.23);
    expect(out.tvl_usd_scope).toBe('token_pool_liquidity');
    expect(TOKEN_LIQUIDITY_SENTENCE).toContain('not a protocol total value locked');
    expect(out.answer).toContain('not a protocol total value locked (TVL)');
    expect(out.answer).toContain(TOKEN_LIQUIDITY_SENTENCE);
    expect(out.answer).toContain('third-party aggregator');
    expect(out.answer).toContain('as of fetch time');
    expect(Date.parse(out.as_of)).not.toBeNaN();
    expect(JSON.stringify(out)).not.toMatch(/\d{20,}/);
    expect(out.receipt.raw_response_sha256).toBe(sha256Hex(RAW));
    expect(out.receipt.upstream_url).toBe(URL_BASE);
    const stored = await getReceiptEvidence(out.receipt.receipt_id);
    expect(String(stored.evidence)).toBe(RAW);
    recordUpstreamOkFromReceipt(out.receipt);
    expect(getUpstreamsSnapshot().geckoterminal?.last_ok).toBeTruthy();
  });

  it('a failed receipt write answers a limitation that names no source and records no upstream failure', async () => {
    const storage = await import('../src/core/storage');
    const spy = vi.spyOn(storage, 'saveReceipt').mockRejectedValueOnce(new Error('disk full'));
    try {
      stub(() => new Response(RAW, { status: 200 }));
      const out: any = await handleTvl({ protocol: QUERY });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(out).not.toHaveProperty('status');
      expect(out.measured).toBe(false);
      expect(out.reason_code).toBe('RECEIPT_PERSIST_FAILED');
      expect(out.reason_code_detail).toBe('persist');
      expect(out.token_liquidity_usd).toBeNull();
      expect(out.tvl_usd).toBeNull();
      expect(out.top_pool).toBeNull();
      expect(out.price_usd).toBeNull();
      expect(out.receipt_stored).toBe(false);
      expect(out.receipt?.audit_url).toBeUndefined();
      expect(out.verdict).toBe('unverified');
      // The aggregator was read; naming it for our failed write would report a source outage we did not have.
      // liquidity_scope names the aggregator on purpose (it says what the metric means), so it is excluded here.
      for (const field of ['answer', 'reason', 'source']) expect(String(out[field])).not.toMatch(/geckoterminal/i);
      expect(JSON.stringify(out)).not.toContain('disk full');
      // Our disk is not the source's failure, so no upstream error may be recorded for it.
      expect(getUpstreamsSnapshot().geckoterminal?.last_error ?? null).toBeNull();
      expect(logs.join('\n')).toContain('"stage":"persist"');
    } finally { spy.mockRestore(); }
  });

  it('a withheld write is not cached: the next call reads and answers the value', async () => {
    const storage = await import('../src/core/storage');
    const spy = vi.spyOn(storage, 'saveReceipt').mockRejectedValueOnce(new Error('disk full'));
    try {
      stub(() => new Response(RAW, { status: 200 }));
      const withheld: any = await handleTvl({ protocol: QUERY });
      expect(withheld.reason_code).toBe('RECEIPT_PERSIST_FAILED');
      const out: any = await handleTvl({ protocol: QUERY });
      expect(out.verdict).toBe('verified');
      expect(out.token_liquidity_usd).toBe(101270596.23);
      // The read itself is reused; what is not reused is the withheld answer.
      expect(spy).toHaveBeenCalledTimes(2);
      expect(await getReceiptEvidence(out.receipt.receipt_id)).toBeTruthy();
    } finally { spy.mockRestore(); }
  });

  it('three parallel calls and a later retry cost one read', async () => {
    stub(async () => { await new Promise((r) => setTimeout(r, 20)); return new Response(RAW, { status: 200 }); });
    const outs = await Promise.all([1, 2, 3].map(() => handleTvl({ protocol: QUERY })));
    expect(calls).toHaveLength(1);
    expect(new Set(outs.map((o: any) => o.token_liquidity_usd))).toEqual(new Set([101270596.23]));
    await handleTvl({ protocol: QUERY.toUpperCase().replace('0X', '0x') });
    expect(calls).toHaveLength(1);
  });

  it('no log line contains the address', async () => {
    stub(() => new Response(RAW, { status: 200 }));
    await handleTvl({ protocol: QUERY });
    resetTokenLiquidityForTests();
    stub(() => new Response('{}', { status: 404 }));
    await code(handleTvl({ protocol: QUERY }));
    stub(() => new Response('', { status: 429, headers: { 'retry-after': '30' } }));
    resetTokenLiquidityForTests();
    await answered(handleTvl({ protocol: QUERY }));
    await answered(handleTvl({ protocol: QUERY }));
    expect(logs.length).toBeGreaterThan(0);
    for (const l of logs) expect(l.toLowerCase()).not.toContain(USDC.toLowerCase().slice(2, 12));
  });
});

describe('refusals', () => {
  it('unknown token (HTTP 404) is TOKEN_LIQUIDITY_NOT_FOUND 422', async () => {
    stub(() => new Response('{"errors":[{"status":"404"}]}', { status: 404 }));
    const e = await code(handleTvl({ protocol: QUERY }));
    expect([e.status, e.code]).toEqual([422, 'TOKEN_LIQUIDITY_NOT_FOUND']);
    expect(e.message).not.toContain(USDC.toLowerCase().slice(2, 12));
  });
  it('null or non-finite total_reserve_in_usd is TOKEN_LIQUIDITY_NOT_FOUND', async () => {
    for (const v of [null, 'abc', 'Infinity']) {
      resetTokenLiquidityForTests();
      const j = JSON.parse(RAW); j.data.attributes.total_reserve_in_usd = v;
      stub(() => new Response(JSON.stringify(j), { status: 200 }));
      const e = await code(handleTvl({ protocol: QUERY }));
      expect([e.status, e.code]).toEqual([422, 'TOKEN_LIQUIDITY_NOT_FOUND']);
    }
  });
  it('429 is TOKEN_LIQUIDITY_UNAVAILABLE, sets a fixed-label backoff, and the next call makes no read', async () => {
    stub(() => new Response('', { status: 429, headers: { 'retry-after': '30' } }));
    const e = await answered(handleTvl({ protocol: QUERY }));
    expect(e.reason_code).toBe('TOKEN_LIQUIDITY_UNAVAILABLE');
    expect(e.reason_code_detail).toBe('http_429');
    expect(String(e.answer)).toContain('http_429');
    expect(calls).toHaveLength(1);
    const line = logs.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((j) => j?.event === 'liquidity_backoff_set');
    expect(line).toEqual({ event: 'liquidity_backoff_set', cause: 'http_429', retry_after: 'le_60s', limit_scope: 'other' });
    const e2 = await answered(handleTvl({ protocol: QUERY }));
    expect(e2.reason_code).toBe('TOKEN_LIQUIDITY_UNAVAILABLE');
    expect(e2.reason_code_detail).toBe('backoff');
    expect(String(e2.answer)).toContain('backoff');
    expect(calls).toHaveLength(1);
    expect(getUpstreamsSnapshot().geckoterminal?.last_error).toBe('TOKEN_LIQUIDITY_UNAVAILABLE');
  });
  it('401 is an auth failure, TOKEN_LIQUIDITY_UNAVAILABLE, not not-found', async () => {
    stub(() => new Response('', { status: 401 }));
    const e = await answered(handleTvl({ protocol: QUERY }));
    expect(e.reason_code).toBe('TOKEN_LIQUIDITY_UNAVAILABLE');
    expect(e.reason_code_detail).toBe('http_401');
  });
  it('403 and 5xx are TOKEN_LIQUIDITY_UNAVAILABLE', async () => {
    for (const status of [403, 503]) {
      resetTokenLiquidityForTests();
      stub(() => new Response('', { status }));
      const e = await answered(handleTvl({ protocol: QUERY }));
      expect(e.reason_code).toBe('TOKEN_LIQUIDITY_UNAVAILABLE');
      expect(e.reason_code_detail).toBe(status === 403 ? 'http_403' : 'http_5xx');
    }
  });
  it('malformed body is TOKEN_LIQUIDITY_UNAVAILABLE with the parse stage', async () => {
    for (const raw of ['not json', JSON.stringify({ data: { type: 'token', id: 'base_0x0000000000000000000000000000000000000001', attributes: { address: '0x0000000000000000000000000000000000000001', symbol: 'X', total_reserve_in_usd: '1' } } })]) {
      resetTokenLiquidityForTests();
      stub(() => new Response(raw, { status: 200 }));
      const e = await answered(handleTvl({ protocol: QUERY }));
      expect(e.reason_code).toBe('TOKEN_LIQUIDITY_UNAVAILABLE');
      expect(e.reason_code_detail).toBe('parse');
      expect(String(e.answer)).toContain('parse');
    }
  });
  it('the 21st distinct read within a minute is answered as a budget limitation without a fetch', async () => {
    stub(() => new Response(RAW, { status: 200 }));
    const addr = (i: number) => '0x' + i.toString(16).padStart(40, '0');
    let budgeted = 0;
    for (let i = 1; i <= 21; i++) {
      // each distinct token fails identity (parse) but still costs a read start
      const out: any = await handleTvl({ protocol: `${addr(i)} on base` });
      if (out.reason_code_detail === 'budget') { budgeted++; expect(out.token_liquidity_usd).toBeNull(); }
    }
    expect(budgeted).toBe(1);
    expect(calls).toHaveLength(20);
  });
});

describe('everything else keeps the old path', () => {
  it('two addresses, an unknown chain, or no chain never read GeckoTerminal and answer PROTOCOL_NOT_FOUND with no value', async () => {
    stub(() => new Response(RAW, { status: 200 }));
    for (const q of [`${USDC} and ${USDC.replace('8335', '8336')} on base`, `${USDC} on solana`, `${USDC}`]) {
      const out: any = await handleTvl({ protocol: q });
      expect(out.reason_code).toBe('PROTOCOL_NOT_FOUND');
      expect(out.tvl_usd).toBeNull();
    }
    expect(calls).toHaveLength(0);
  });
  it('a protocol name next to the address and chain keeps today\'s behaviour and never reads GeckoTerminal', async () => {
    stub(() => new Response(RAW, { status: 200 }));
    const out: any = await handleTvl({ protocol: `aave-v3 ${USDC} on base` }).catch((e) => e);
    expect(calls).toHaveLength(0);
    expect(out.tvl_usd_scope).toBeUndefined();
    expect(out.token_liquidity_usd).toBeUndefined();
  });
});
