// The claim layer must name what actually ran. One named observation is not a
// verification, and the answer must not assert an agreement that never happened.
// These tests assert the served labels and fields, not the source path.
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../src/core/storage', () => ({ saveReceipt: vi.fn(async () => { }) }));
import { type ObservationSource } from '../src/core/observedSources';
import { createFinanceObservationHandlers } from '../src/handlers/financeObservations';
const approval = { termsUrl: 'https://example.org/terms', checkedAt: '2026-11-22T00:00:00Z', commercialUse: true as const, redistribution: true as const };
function pool(extra: Record<string, unknown> = {}, ageMs = 0): ObservationSource<any, any> {
    return {
        name: 'DEX Screener named pool reserve liquidity', approval,
        read: async () => { const t = new Date(Date.now() - ageMs).toISOString(); return { identity: JSON.stringify(['ethereum', 'usdc/weth 0.05%']), sourceUrl: 'https://example.org/pool', rawBody: 'fixture', observedAt: t, fetchedAt: t, value: { pool: 'USDC/WETH 0.05%', chain: 'ethereum', liquidityUsd: 55961291.7, ...extra } }; }
    };
}
function failing(name: string): ObservationSource<any, any> { return { name, approval, read: async () => { throw new Error('source outage'); } }; }
const serve = (sources: ObservationSource<any, any>[]) => createFinanceObservationHandlers({ price: [], liquidity: sources, yield: [] }).liquidity({ pool: 'USDC/WETH 0.05%', chain: 'ethereum' }) as Promise<any>;
afterEach(() => vi.clearAllMocks());
it('one named observation answers single_source with a cross_check that says nothing was compared', async () => {
    const r = await serve([pool()]);
    expect(r.verdict).toBe('single_source');
    expect(r.confidence).toBe(0.7);
    expect(r.cross_check).toMatchObject({ status: 'not_run', sources_compared: 0, sources_observed: 1, sources_failed: [], difference_percent: null, tolerance_percent: null });
    expect(String(r.cross_check.note)).toContain('no second source was attempted');
    expect(r.metric).toBe('total pool reserve liquidity');
    expect(r.unit).toBe('USD');
    expect(r.observations).toHaveLength(1);
    expect(r.observations[0]).toMatchObject({ source: 'DEX Screener named pool reserve liquidity', liquidity_usd: 55961291.7 });
    expect(Number.isFinite(Date.parse(r.observed_at))).toBe(true);
    expect(r.liquidity_usd).toBe(55961291.7);
    // The graded field says what happened: no confirmation ran, and the method is the one our record holds.
    expect(String(r.answer)).toContain('No independent confirmation was available: no second source was attempted for this request.');
    expect(String(r.answer)).toContain("the provider's reported USD liquidity for this exact pair (liquidity.usd)");
    expect(String(r.answer)).toContain('not executable depth at a slippage threshold');
    expect(r.observed_at_semantics).toBe('retrieval time; the source exposes no pool reserve observation timestamp');
});
it('confidence falls for a stale observation and again when a fallback leg answered', async () => {
    expect((await serve([pool({}, 120000)])).confidence).toBe(0.6);
    expect((await serve([failing('primary'), pool()])).confidence).toBe(0.65);
    expect((await serve([failing('primary'), pool({}, 120000)])).confidence).toBe(0.55);
});
it('pool fields ride along only when the same record carried them, under the record\'s own names', async () => {
    const withFields = await serve([pool({ dex: 'uniswap', poolDisplayName: 'USDC / WETH 0.05%', baseTokenPriceUsd: 0.9998, volume24hUsd: 12345678.9 })]);
    expect(withFields).toMatchObject({ dex: 'uniswap', pool_display_name: 'USDC / WETH 0.05%', base_token_price_usd: 0.9998, volume_24h_usd: 12345678.9 });
    // A record's display name is not its short pool_name, and its base-token price is not a pair price.
    expect(withFields.pool_name).toBeUndefined();
    expect(withFields.price_usd).toBeUndefined();
    const bare = await serve([pool()]);
    for (const k of ['dex', 'pool_display_name', 'base_token_price_usd', 'volume_24h_usd']) expect(bare[k]).toBeUndefined();
});
it('no configured source answers the refusal envelope with a null measurement, not a no_data record', async () => {
    const empty = await createFinanceObservationHandlers({ price: [], liquidity: [], yield: [] }).liquidity({ pool: 'USDC/WETH 0.05%', chain: 'ethereum' }) as any;
    expect(empty.verdict).toBe('unverified');
    expect(empty.liquidity_usd).toBeNull();
});

it('a source we asked and did not hear from is named as not answering, and the note agrees', async () => {
    const r = await serve([failing('GeckoTerminal exact pool reserve liquidity'), pool()]);
    expect(r.verdict).toBe('single_source');
    expect(r.confidence).toBe(0.65);
    expect(String(r.answer)).toContain('No independent confirmation was available: GeckoTerminal exact pool reserve liquidity did not answer for this request.');
    expect(String(r.cross_check.note)).toBe('one named observation answered; the other source (GeckoTerminal exact pool reserve liquidity) did not answer, so no agreement is claimed');
    expect(r.cross_check.sources_failed).toEqual(['GeckoTerminal exact pool reserve liquidity']);
});
it('a source our own gate skipped is never named and costs no confidence', async () => {
    const skipped: ObservationSource<any, any> = { name: 'GeckoTerminal exact pool reserve liquidity', approval: { ...approval, commercialUse: false as any }, read: async () => { throw new Error('must not be called'); } };
    const r = await serve([skipped, pool()]);
    expect(r.confidence).toBe(0.7);
    expect(String(r.answer)).not.toContain('GeckoTerminal');
    expect(String(r.answer)).toContain('no second source was attempted for this request');
    expect(String(r.cross_check.note)).toBe('one named observation answered; no second source was attempted, so no agreement is claimed');
    expect(r.cross_check.sources_failed).toEqual([]);
});
it('the served base-token price is the base token\'s, not the quote token\'s', async () => {
    // The record carries both prices; only the base one may fill base_token_price_usd.
    const r = await serve([pool({ baseTokenPriceUsd: 1682.1 })]);
    expect(r.base_token_price_usd).toBe(1682.1);
});
it('the note counts the sources that did not answer, and the sentence names the same ones', async () => {
    const r = await serve([failing('GeckoTerminal exact pool reserve liquidity'), failing('DEX Screener named pool reserve liquidity'), pool()]);
    expect(String(r.answer)).toContain('GeckoTerminal exact pool reserve liquidity did not answer for this request');
    expect(String(r.answer)).toContain('DEX Screener named pool reserve liquidity did not answer for this request');
    expect(String(r.cross_check.note)).toBe('one named observation answered; the other 2 sources (GeckoTerminal exact pool reserve liquidity, DEX Screener named pool reserve liquidity) did not answer, so no agreement is claimed');
    expect(r.cross_check.sources_failed).toHaveLength(2);
});
