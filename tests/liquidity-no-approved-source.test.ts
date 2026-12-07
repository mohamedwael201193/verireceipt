// A policy refusal on every call is a guaranteed zero. LIQUIDITY_DEPTH_VERIFY_GENERAL is a
// legitimate ask (protocol record: class judgment, state active), so when no approved source
// yields a current identity-matching observation the intent is ANSWERED with a disclosed null
// instead of refused with a 502. These tests assert the served sentence and fields, not the path.
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../src/core/storage', () => ({ saveReceipt: vi.fn(async () => { }) }));
import { saveReceipt } from '../src/core/storage';
import { type ObservationSource } from '../src/core/observedSources';
import { createFinanceObservationHandlers, unconfiguredFinanceHandlers } from '../src/handlers/financeObservations';
const approval = { termsUrl: 'https://example.org/terms', checkedAt: '2026-11-22T00:00:00Z', commercialUse: true as const, redistribution: true as const };
const sentence = (detail: string) => `No value was measured: no current identity-matching observation from a source with reviewed terms or scoped owner risk acceptance${detail}. No value is claimed, nothing was substituted, and no receipt was written for this answer.`;
function failing(name: string): ObservationSource<any, any> { return { name, approval, read: async () => { throw new Error('source outage'); } }; }
function pool(name: string, chain: string, usd: number): ObservationSource<any, any> { return { name, approval, read: async () => ({ identity: JSON.stringify([chain.toLowerCase(), name.toLowerCase()]), sourceUrl: 'https://example.org/pool', rawBody: 'fixture', observedAt: new Date().toISOString(), fetchedAt: new Date().toISOString(), value: { pool: name, chain, liquidityUsd: usd } }) }; }
afterEach(() => vi.clearAllMocks());
it('no approved source at all answers the disclosed null instead of refusing', async () => {
    const r: any = await unconfiguredFinanceHandlers.liquidity({ pool: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640', chain: 'ethereum' });
    expect(r.verdict).toBe('unverified');
    expect(r.confidence).toBe(0);
    expect(r.liquidity_usd).toBeNull();
    expect(r.reason_code).toBe('NO_APPROVED_SOURCE_OBSERVATION');
    expect(r.receipt_stored).toBe(false);
    // No receipt was stored, so the served receipt must not carry a link that cannot resolve.
    expect((r.receipt as Record<string, unknown>).audit_url).toBeUndefined();
    expect(r.answer).toBe(sentence(' (no source is approved to be contacted)'));
    expect(r.pool).toBe('0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640');
    expect(r.chain).toBe('ethereum');
    expect(saveReceipt).not.toHaveBeenCalled();
});
it('approved sources that all fail answer the disclosed null and name what was tried', async () => {
    const h = createFinanceObservationHandlers({ price: [], liquidity: [failing('dex'), failing('gecko')], yield: [] });
    const r: any = await h.liquidity({ pool: 'USDC/WETH 0.05%', chain: 'ethereum' });
    expect(r.verdict).toBe('unverified');
    expect(r.liquidity_usd).toBeNull();
    expect(r.sources_tried).toEqual(['dex:unavailable', 'gecko:unavailable']);
    expect((r.receipt as Record<string, unknown>).audit_url).toBeUndefined();
    expect(r.answer).toBe(sentence('; sources tried: dex:unavailable, gecko:unavailable'));
    expect(saveReceipt).not.toHaveBeenCalled();
});
it('a source that is not approved is never called and is not reported as tried', async () => {
    const s = failing('unlicensed');
    (s as any).approval = { ...approval, redistribution: false };
    s.read = vi.fn();
    const h = createFinanceObservationHandlers({ price: [], liquidity: [s], yield: [] });
    const r: any = await h.liquidity({ pool: 'UNI/WETH representative', chain: 'ethereum' });
    expect(s.read).not.toHaveBeenCalled();
    expect(r.verdict).toBe('unverified');
    expect(r.sources_tried).toEqual(['unlicensed:unapproved']);
    expect(r.answer).toBe(sentence('; sources tried: unlicensed:unapproved'));
});
it('a current identity-matching observation answers the measured value under the single_source label', async () => {
    const h = createFinanceObservationHandlers({ price: [], liquidity: [pool('USDC/WETH 0.05%', 'ethereum', 123456)], yield: [] });
    const r: any = await h.liquidity({ pool: 'USDC/WETH 0.05%', chain: 'ethereum' });
    // One named observation answered. "verified" claimed a verification that never ran.
    expect(r.verdict).toBe('single_source');
    expect(r.liquidity_usd).toBe(123456);
    expect(r.reason_code).toBeUndefined();
    expect(saveReceipt).toHaveBeenCalledTimes(1);
});
it('the disclosed null keeps the caller pool and chain verbatim, never a substituted pool', async () => {
    const h = createFinanceObservationHandlers({ price: [], liquidity: [failing('dex')], yield: [] });
    const r: any = await h.liquidity({ pool: '0x1d42064Fc4Beb5F8aAF85F4617AE8b3b5B8Bd801', chain: 'arb' });
    expect(r.pool).toBe('0x1d42064Fc4Beb5F8aAF85F4617AE8b3b5B8Bd801');
    expect(r.chain).toBe('arbitrum');
    expect(r.liquidity_usd).toBeNull();
});
it('price still refuses when no approved source answers, and yield answers the limitation', async () => {
    await expect(unconfiguredFinanceHandlers.price({ symbol: 'BTC' })).rejects.toMatchObject({ status: 502, code: 'APPROVED_SOURCES_UNAVAILABLE' });
    // A yield ask with no reviewed source is a legitimate ask: it is answered with the limitation, never a value.
    const out: any = await unconfiguredFinanceHandlers.yield({ project: 'aave-v3', symbol: 'USDC', chain: 'ethereum' });
    expect(out).toMatchObject({ project: 'aave-v3', symbol: 'USDC', chain: 'ethereum', supply_apy: null, measured: false, reason_code: 'NO_APPROVED_SOURCE_OBSERVATION', receipt_stored: false, verdict: 'unverified', confidence: 0 });
    expect(String(out.answer)).toContain('No value was measured');
});
