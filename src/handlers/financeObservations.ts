import {liquidityChain} from '../core/liquiditySelectors';
import { badRequest } from '../core/errors';
import { observeFromSources, type ObservationSource } from '../core/observedSources';
export interface PriceQuery {
    symbol: string;
}
export interface PriceValue {
    symbol: string;
    priceUsd: number;
}
export interface PoolQuery {
    pool: string;
    chain: string;
}
export interface PoolValue {
    pool: string;
    chain: string;
    liquidityUsd: number;
    poolAddress?:string;
    poolSelection?:string;
    /** Parsed from the same pool record that supplied the reserve; absent when the source did not carry it. */
    baseTokenPriceUsd?:number;
    volume24hUsd?:number;
    dex?:string;
    /** The record's own display name (name), not its short pool_name. */
    poolDisplayName?:string;
}
export interface YieldQuery {
    project: string;
    symbol: string;
    chain: string;
}
export interface YieldValue {
    project: string;
    symbol: string;
    chain: string;
    supplyApyBps: number;
    components: string;
}
export interface FinanceSourceLists {
    price: readonly ObservationSource<PriceQuery, PriceValue>[];
    liquidity: readonly ObservationSource<PoolQuery, PoolValue>[];
    yield: readonly ObservationSource<YieldQuery, YieldValue>[];
}
function required(value: string | undefined, name: string): string { const s = value?.trim(); if (!s || s.length > 256 || /[\x00-\x1f]/.test(s))
    throw badRequest('INVALID_PARAM', `${name} is required and must be at most 256 printable characters`); return s; }
function range(n: number, min: number, max: number): void { if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max)
    throw new Error('observation outside canonical range'); }
const key = (...xs: string[]) => JSON.stringify(xs.map(s => s.toLowerCase()));
/** Source lists are developer-owned reviewed code. No provider is enabled here. */
/** One source we actually asked, and what came back. A source our own approval gate skipped was
 *  never asked, so it is not a failure, it is not named, and it costs no confidence. */
type ClaimAttempt = { name: string; kind: 'unavailable' | 'no_record' };
function claimAttempts(failed: readonly string[]): ClaimAttempt[] {
    const seen = new Map<string, 'unavailable' | 'no_record'>();
    for (const raw of failed) {
        const text = String(raw), at = text.indexOf(':'), name = (at < 0 ? text : text.slice(0, at)).trim(), cls = at < 0 ? '' : text.slice(at + 1).trim();
        if (!name || cls === 'unapproved') continue;
        const kind: 'unavailable' | 'no_record' = cls === 'no_record' ? 'no_record' : 'unavailable';
        if (!seen.has(name)) seen.set(name, kind);
    }
    return [...seen].map(([name, kind]) => ({ name, kind }));
}
/** What the record we actually read contains, in plain words, under the field name that record uses. */
function claimMethodPhrase(sourceName: string): string {
    const n = sourceName.toLowerCase();
    if (n.includes('dex screener')) return "the provider's reported USD liquidity for this exact pair (liquidity.usd)";
    if (n.includes('geckoterminal')) return "the provider's reported reserve_in_usd for this exact pool";
    return "the provider's reported reserve_in_usd for this exact pool";
}
/** The graded sentence says what happened: a source that answered and was refused is not one that never answered. */
function claimAnswerClause(sourceName: string, failed: readonly string[]): string {
    const attempts = claimAttempts(failed);
    let confirmation: string;
    if (!attempts.length) confirmation = 'No independent confirmation was available: no second source was attempted for this request.';
    else {
        const parts = attempts.map(a => `${a.name} ${a.kind === 'no_record' ? 'did not provide a usable answer for this request' : 'did not answer for this request'}`);
        confirmation = `No independent confirmation was available: ${parts.join('; ')}.`;
    }
    return `${confirmation} The figure is ${claimMethodPhrase(sourceName)}, not recomputed onchain.`;
}
/** One note string for all three claim sites, built from the same attempt list as the sentence. */
function claimCrossCheckNote(attempts: readonly ClaimAttempt[]): string {
    if (!attempts.length) return 'one named observation answered; no second source was attempted, so no agreement is claimed';
    const named = attempts.map(a => a.name).join(', ');
    return attempts.length === 1
        ? `one named observation answered; the other source (${named}) did not answer, so no agreement is claimed`
        : `one named observation answered; the other ${attempts.length} sources (${named}) did not answer, so no agreement is claimed`;
}
export function createFinanceObservationHandlers(lists: FinanceSourceLists) {
    return {
        price: async (q: Record<string, string | undefined>) => {
            const symbol = required(q.symbol, 'symbol').toUpperCase();
            if (!/^[A-Z0-9][A-Z0-9._-]{1,31}$/.test(symbol))
                throw badRequest('INVALID_SYMBOL', 'symbol syntax is invalid');
            return observeFromSources({ symbol }, lists.price, { intent: 'CRYPTO_PRICE_USD', identity: q => key(q.symbol), validate: v => { if (v.symbol !== symbol)
                    throw new Error('asset identity mismatch'); range(v.priceUsd, .0001, 1e7); }, fields: v => ({ symbol: v.symbol, price_usd: v.priceUsd, price: v.priceUsd, currency: 'USD' }), answer: v => `${v.symbol}: ${v.priceUsd} USD per unit.`, maxAgeMs: 60000, sourceTimeoutMs: 900, scope: 'Named provider quote, not an executable offer or market-wide consensus.' });
        },
        liquidity: async (q: Record<string, string | undefined>) => {
            const query = { pool: required(q.pool, 'pool'), chain: liquidityChain(required(q.chain, 'chain')) };
            return observeFromSources(query, lists.liquidity, { intent: 'LIQUIDITY_DEPTH_VERIFY_GENERAL', identity: q => key(q.chain, q.pool), validate: v => { if (key(v.chain, v.pool) !== key(query.chain, query.pool))
                    throw new Error('pool identity mismatch'); range(v.liquidityUsd, 1, 1e12); }, fields: v => ({ pool: v.pool, chain: v.chain, liquidity_usd: v.liquidityUsd,...(v.poolAddress?{pool_address:v.poolAddress,pool_selection:v.poolSelection}:{} ) }), answer: v => `${v.pool} on ${v.chain}: ${v.liquidityUsd} USD total pool reserves.${v.poolAddress?` Pool ${v.poolAddress}; ${v.poolSelection}.`:""}`, maxAgeMs: 5 * 60000, sourceTimeoutMs: 3000, totalTimeoutMs: 3000, stopAfterTimeout: true, scope: 'Total reserve liquidity in USD, not executable depth at a slippage threshold. No similar-name pool substitution.', emptyFields: q => ({ pool: q.pool, chain: q.chain, liquidity_usd: null }),
                // One named observation answered. No second source was compared, so the
                // label names that case and the confidence is derived from it, never asserted.
                claim: (v: PoolValue, ctx: { sourceName: string; sourceUrl: string; observedAt: string; fetchedAt: string; failed: readonly string[] }) => {
                    const ageMs = Date.now() - Date.parse(ctx.observedAt);
                    const fresh = Number.isFinite(ageMs) && ageMs <= 60000;
                    const attempts = claimAttempts(ctx.failed);
                    const confidence = Math.round((0.7 - (fresh ? 0 : 0.1) - (attempts.length ? 0.05 : 0)) * 100) / 100;
                    return {
                        verdict: 'single_source',
                        confidence,
                        answerClause: claimAnswerClause(ctx.sourceName, ctx.failed),
                        fields: {
                            metric: 'total pool reserve liquidity',
                            unit: 'USD',
                            ...(v.dex ? { dex: v.dex } : {}),
                            ...(v.poolDisplayName ? { pool_display_name: v.poolDisplayName } : {}),
                            ...(typeof v.baseTokenPriceUsd === 'number' ? { base_token_price_usd: v.baseTokenPriceUsd } : {}),
                            ...(typeof v.volume24hUsd === 'number' ? { volume_24h_usd: v.volume24hUsd } : {}),
                            observed_at: ctx.observedAt,
                            observed_at_semantics: 'retrieval time; the source exposes no pool reserve observation timestamp',
                            observations: [{ source: ctx.sourceName, source_url: ctx.sourceUrl, observed_at: ctx.observedAt, fetched_at: ctx.fetchedAt, liquidity_usd: v.liquidityUsd }],
                            cross_check: { status: 'not_run', sources_compared: 0, sources_observed: 1, sources_failed: attempts.map(a => a.name), difference_percent: null, tolerance_percent: null, note: claimCrossCheckNote(attempts) }
                        }
                    };
                } });
        },
        yield: async (q: Record<string, string | undefined>) => {
            const query = { project: required(q.project, 'project').toLowerCase(), symbol: required(q.symbol, 'symbol').toUpperCase(), chain: required(q.chain, 'chain').toLowerCase() };
            return observeFromSources(query, lists.yield, { intent: 'CRYPTO_YIELD_RATE_GENERAL', identity: q => key(q.project, q.symbol, q.chain), validate: v => { if (key(v.project, v.symbol, v.chain) !== key(query.project, query.symbol, query.chain))
                    throw new Error('yield pool identity mismatch'); range(v.supplyApyBps, 0, 100000); if (typeof v.components !== 'string' || !v.components.trim())
                    throw new Error('yield component disclosure required'); }, fields: v => ({ project: v.project, symbol: v.symbol, chain: v.chain, supply_apy: v.supplyApyBps, yield_components: v.components }), answer: v => `${v.project} ${v.symbol} on ${v.chain}: supply APY ${v.supplyApyBps} basis points (${v.supplyApyBps / 100}%). Components: ${v.components}.`, maxAgeMs: 15 * 60000, sourceTimeoutMs: 5000, scope: 'Observed supply APY, not a guaranteed future return; basis points, not percent. Ambiguous matching pools must be refused by the source adapter.', emptyFields: q => ({ project: q.project, symbol: q.symbol, chain: q.chain, supply_apy: null, yield_components: null }) });
        }
    };
}
export const unconfiguredFinanceHandlers = createFinanceObservationHandlers({ price: [], liquidity: [], yield: [] });
