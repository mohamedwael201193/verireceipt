import {markFailure,failureKind,combineFailures,metricUpstream,type FailureClass} from '../core/upstreamFailureDiagnostics';
import {answerDiagnostics,withAnswerClass} from "../core/answerClass";
import { badRequest, upstreamUnavailable } from '../core/errors';
import { envelope, makeReceipt } from '../core/receipt';
import { saveReceipt } from '../core/storage';
import { CHAIN_RPCS } from '../config/chains';
import { normalizeChain } from './txLookup';
import { ADDRESS_RE } from './tokenContracts';
import {queryFallback} from '../core/queryFallback';
/** Exact native-unit text for presentation only; canonical numeric Gwei is unchanged. */
export function metricNativeText(wei: bigint): string {
    const fraction = (wei % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
    return `${wei / 10n ** 18n}${fraction ? '.' + fraction : ''}`;
}
const IDS: Record<string, string> = { ethereum: '0x1', polygon: '0x89', arbitrum: '0xa4b1', base:'0x2105', optimism:'0xa', bsc:'0x38', avalanche:'0xa86a', gnosis:'0x64' };
// Metric-only extra legs, so a 2-of-N quorum survives two endpoint failures.
// Every host below answered eth_chainId with the expected chain id live from this
// environment on 2026-12-03. Candidates that failed that check (empty body, an
// interstitial page, or the wrong network) are not listed here.
// CHAIN_RPCS is untouched: tx lookup, transfer verification and token supply read it.
export const METRIC_EXTRA_RPCS:Record<string,string[]>={
    ethereum:['https://ethereum.publicnode.com','https://1rpc.io/eth'],
    base:['https://base.publicnode.com','https://1rpc.io/base'],
    arbitrum:['https://arbitrum-one.publicnode.com','https://1rpc.io/arb'],
    optimism:['https://optimism.publicnode.com','https://1rpc.io/op'],
    polygon:['https://polygon.publicnode.com'],
    bsc:['https://bsc.publicnode.com'],
    avalanche:['https://avalanche.publicnode.com'],
    gnosis:['https://gnosis.publicnode.com'],
};
const METRIC_RPCS:Record<string,string[]>={...CHAIN_RPCS,gnosis:['https://rpc.gnosischain.com','https://gnosis.drpc.org','https://gnosis-rpc.publicnode.com']};
const NATIVE:Record<string,string>={polygon:'POL',bsc:'BNB',avalanche:'AVAX',gnosis:'xDAI'};
class ArchiveUnavailable extends Error {constructor(readonly raw:string){super('archive state unavailable');}}
export function metricQueryFallback(q:Record<string,string|undefined>){
 const text=q.query??'';
 const addresses=[...text.matchAll(/(?:^|[^a-z0-9])(0x[0-9a-f]{40})(?![a-z0-9])/gi)].map(m=>m[1]);
 const explicitBlocks=[...text.matchAll(/\bblock\b\s*(\S*)/gi)].map(m=>m[1]);
 const malformedBlock=explicitBlocks.some(value=>!/^\d+[?;!,]?$/.test(value));
 const blocks=[...text.matchAll(/\bblock\s+(\d+)\b(?![.,]\d)/gi)].map(m=>m[1]);
 const bare=[...text.replace(/0x[0-9a-f]+/gi,'').replace(/\bblock\s+\d+\b/gi,'').matchAll(/(?:^|\s)(\d{6,})(?![.,]\d)(?=\s|[.,;?!]|$)/g)].map(m=>m[1]);
 const chains=[...text.matchAll(/\b(ethereum|mainnet|polygon|arbitrum|base|optimism|bsc|bnb|avalanche|gnosis)\b/gi)].map(m=>m[1].toLowerCase());
 const explicitChains=[...text.matchAll(/\b(?:in|on)\s+([a-z][a-z0-9-]*)\b/gi)].map(m=>m[1].toLowerCase());
 const unsupportedChain=explicitChains.some(c=>!['ethereum','mainnet','polygon','arbitrum','base','optimism','bsc','bnb','avalanche','gnosis'].includes(c));
 const metrics=[...text.matchAll(/\b(transaction[ _-]+count|tx_count|nonce|transactions|balance)\b/gi)].map(m=>m[1].toLowerCase()==='balance'?'balance':'tx_count');
 const remaining=text.replace(/\b(?:in|on)\s+[a-z][a-z0-9-]*\b/gi,'').replace(/0x[0-9a-f]+/gi,'').replace(/\bblock\s+[+-]?[\d.,]+/gi,'').replace(/\b\d{6,}\b/g,'').replace(/\b(transaction[ _-]+count|tx_count|nonce|transactions|balance|ethereum|mainnet|polygon|arbitrum|base|optimism|bsc|bnb|avalanche|gnosis)\b/gi,'').replace(/\b(the|a|an|of|on|at|for|address|account|wallet|what|is|was|verify|check|please|show|me|held|by|in|and)\b/gi,'').replace(/[\s?.,:;!]/g,'');
 q=queryFallback(q,'address',()=>addresses.length>1?'invalid_address':addresses[0]);
 q=queryFallback(q,'block',()=>malformedBlock||blocks.length+bare.length>1?'invalid_block':blocks[0]??bare[0]);
 q=queryFallback(q,'chain',()=>unsupportedChain||chains.length>1||!!remaining&&q.metric!==undefined?'unsupported_chain':chains[0]);
 q=queryFallback(q,'metric',()=>metrics.length>1||remaining?'unsupported_metric':metrics[0]);return q;
}

interface Leg {
    url: string;
    hash: string;
    balance: string;
    nonce: string;
    raw: string[];
}
// A timed-out caller does not release ownership of an abort-ignoring source.
type ProviderFailure = 'not_finalized' | 'rate_limited' | 'timeout' | 'wrong_chain' | 'other';
class MetricProviderFailure extends Error {
    constructor(readonly failureClass: ProviderFailure, message: string, readonly gap?: bigint) {super(message);}
}
class MetricDeadline extends MetricProviderFailure {
    constructor(message: string) {super('timeout',message);}
}
// Most frequent class; ties use this fixed order, independent of provider arrival.
const FAILURE_ORDER: ProviderFailure[] = ['not_finalized','rate_limited','timeout','wrong_chain','other'];
function providerDiagnostics(failures: ProviderFailure[], fullLegCount: number) {
    const dominant = [...FAILURE_ORDER].sort((a,b) => failures.filter(x=>x===b).length-failures.filter(x=>x===a).length)[0];
    return {full_leg_count:fullLegCount,...(failures.length ? {provider_failure:dominant} : {})};
}
// Closed label for how far the requested block is ahead of the finalized head (smallest gap over responding providers).
type FinalizedGap = 'le_32' | 'le_1000' | 'gt_1000' | 'unknown';
function finalizedGapLabel(gaps: Array<bigint | undefined>): FinalizedGap {
    const known = gaps.filter((g): g is bigint => typeof g === 'bigint');
    if (!known.length) return 'unknown';
    const min = known.reduce((a,b) => b < a ? b : a);
    return min <= 32n ? 'le_32' : min <= 1000n ? 'le_1000' : 'gt_1000';
}
const activeMetricCalls = new Set<string>();
// Identical concurrent questions share one read: the same block-pinned value is
// being asked for, so the burst pays for one provider round and then the cache.
const metricInflight = new Map<string, Promise<Record<string, unknown>>>();
// Positive quorum results only. The key carries the resolved block, never
// "latest": a block-pinned value cannot change, so a hit is the same verified
// read, disclosed with served_from_cache and the original acquisition time.
// Nothing negative is ever cached. Bounded by entry count and age so memory
// stays flat under traffic.
const POSITIVE_CACHE_MAX = 256;
const POSITIVE_CACHE_TTL_MS = 60 * 60_000;
const positiveCache = new Map<string, { at: number; fetchedAt: string; result: Record<string, unknown> }>();
// Test seam: the fallback tier is part of the provider set under test, so a
// suite that models a fixed provider list can switch it off.
let metricExtras: Record<string, string[]> = METRIC_EXTRA_RPCS;
export function setMetricExtrasForTests(extras?: Record<string, string[]>): void {
    metricExtras = extras ?? METRIC_EXTRA_RPCS;
}
export function resetMetricCallsForTests() { activeMetricCalls.clear(); positiveCache.clear(); metricInflight.clear(); }
async function call(url: string, method: string, params: unknown[], deadline: number): Promise<{
    result: any;
    raw: string;
}> {
    if (activeMetricCalls.has(url) || activeMetricCalls.size >= 16) throw Error('metric source capacity unavailable');
    if (Date.now() >= deadline) throw new MetricDeadline('metric deadline');
    activeMetricCalls.add(url);
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let diagnosticStage:'unreachable'|'bad_payload'='unreachable';
    const io = (async () => {
    try {
        if (Date.now() >= deadline)
            throw new MetricDeadline('metric deadline');
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), redirect: 'error', signal: abort.signal });
        if (!r.ok)
            throw new MetricProviderFailure(r.status === 429 ? 'rate_limited' : 'other', `RPC HTTP ${r.status}`);
        const reader = r.body?.getReader();
        if (!reader)
            throw new Error('missing body');
        const parts: Uint8Array[] = [];
        let size = 0;
        try {
            while (true) {
                const p = await reader.read();
                if (p.done)
                    break;
                size += p.value.length;
                if (size > 65536) {
                    diagnosticStage='bad_payload';
                    await reader.cancel();
                    throw new Error('RPC body limit');
                }
                parts.push(p.value);
            }
        }
        finally {
            reader.releaseLock();
        }
        diagnosticStage='bad_payload';
        const raw = Buffer.concat(parts).toString('utf8');
        const j = JSON.parse(raw);
        if(j.jsonrpc==='2.0'&&j.id===1&&j.error&&!Object.hasOwn(j,'result')&&['eth_getBalance','eth_getTransactionCount'].includes(method)&&Number.isInteger(j.error.code)&&typeof j.error.message==='string'&&j.error.message.length<=500&&/archive requests require|missing trie node|no state found for block|unknown state|historical state.*unavailable|state.*pruned/i.test(j.error.message))throw new ArchiveUnavailable(raw);
        if (j.jsonrpc !== '2.0' || j.id !== 1 || j.error || !Object.hasOwn(j, 'result'))
            throw new Error('invalid RPC envelope');
        return { result: j.result, raw };
    }
    catch(error){try{markFailure(error,error instanceof MetricProviderFailure&&error.failureClass==='rate_limited'?'rate_limited':diagnosticStage);}catch{}throw error;}
    finally { activeMetricCalls.delete(url); }
    })();
    try {
        return await Promise.race([io, new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                abort.abort();
                // A single slow provider is a provider failure, not the global
                // budget: the request still has time to try another endpoint.
                reject(new MetricProviderFailure('timeout', 'metric per-call timeout'));
            }, Math.max(0, Math.min(1800, deadline - Date.now())));
        })]);
    } finally {
        clearTimeout(timer);
    }

}
const METRIC_ALIASES:Record<string,'balance'|'tx_count'>={
    balance:'balance',native_balance:'balance',eth_balance:'balance',pol_balance:'balance',native_coin_balance:'balance',balance_of:'balance',
    tx_count:'tx_count',transaction_count:'tx_count',nonce:'tx_count',tx_nonce:'tx_count',transactions:'tx_count',txcount:'tx_count',
};
/** Closed-table normalisation of the metric parameter: trim, lowercase, runs of spaces, hyphens and underscores become one underscore.
 * Returns the canonical metric, or null when the value is not in the table. Never returns the input text. */
export function normalizeMetric(raw:string):'balance'|'tx_count'|null{
    const k=raw.trim().toLowerCase().replace(/[\s_-]+/g,'_');
    return Object.hasOwn(METRIC_ALIASES,k)?METRIC_ALIASES[k]:null;
}
const qty = (x: unknown): bigint => { if (typeof x !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(x))
    throw new Error('invalid hex quantity'); return BigInt(x); };
// Diagnostics only: track questions without joining, blocking or changing their work.
interface OverlapGroup { active: number; sawOverlap: boolean }
const metricOverlaps = new Map<string,OverlapGroup>();
export async function handleOnchainMetric(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
    query=metricQueryFallback(query);
    const address = query.address?.trim();
    if (!address || !ADDRESS_RE.test(address))
        throw badRequest('INVALID_ADDRESS', 'an explicit EVM address is required');
    const b = query.block?.trim();
    if (!b || !/^\d{1,13}$/.test(b) || BigInt(b) > 1000000000000n)
        throw badRequest('INVALID_BLOCK', 'block must be an integer from 0 to 1000000000000');
    const block = BigInt(b);
    const tag = '0x' + block.toString(16);
    const chain = normalizeChain(query.chain?.trim().toLowerCase()==='bnb'?'bsc':query.chain ?? 'ethereum');
    if (!chain || !IDS[chain])
        throw badRequest('UNSUPPORTED_CHAIN', 'supported chains: ethereum, polygon, arbitrum, base, optimism, bsc, avalanche, gnosis');
    const metric = normalizeMetric(query.metric ?? 'balance');
    if (metric === null)
        throw badRequest('INVALID_METRIC', 'metric must be balance or tx_count');
    const key=JSON.stringify([address.toLowerCase(),block.toString(),chain,metric]);
    const group=metricOverlaps.get(key)??{active:0,sawOverlap:false};
    if(group.active>0)group.sawOverlap=true;
    group.active++;
    metricOverlaps.set(key,group);
    try {
        // One workflow per identical question: a burst shares the read.
        let work = metricInflight.get(key);
        const joined = work !== undefined;
        if (!work) {
            work = runMetricWorkflow(address,block,tag,chain,metric);
            metricInflight.set(key, work);
            const owned = work;
            const release = () => { if (metricInflight.get(key) === owned) metricInflight.delete(key); };
            void owned.then(release, release);
        }
        const result=await work;
        return withAnswerClass({...result},'ONCHAIN_METRIC_VERIFY_GENERAL',{
            ...answerDiagnostics('ONCHAIN_METRIC_VERIFY_GENERAL',result).answerClass,
            concurrent_identical_in_flight:(joined||group.sawOverlap)?'some':'none',
        });
    } catch(err) {
        // Coalesced callers share one failed promise, so each gets its own copy
        // of the failure: one caller's metadata never rides on another's object.
        const failure=err&&typeof err==='object'
            ?Object.defineProperties(Object.create(Object.getPrototypeOf(err)),Object.getOwnPropertyDescriptors(err))
            :err;
        // V8 keeps the stack on the original as an own accessor, so the descriptor
        // copy is not enough: pin the original stack text onto the copy.
        if(failure instanceof Error && err instanceof Error)Object.defineProperty(failure,'stack',{value:err.stack,writable:true,configurable:true});
        // The copy carries no process-local metadata of its own, so the class the
        // failing read already recorded is read from the original and re-attached.
        const inherited=answerDiagnostics('ONCHAIN_METRIC_VERIFY_GENERAL',err).answerClass;
        if(failure && typeof failure==='object')withAnswerClass(failure,'ONCHAIN_METRIC_VERIFY_GENERAL',{
            ...inherited,
            concurrent_identical_in_flight:group.sawOverlap?'some':'none',
        });
        throw failure;
    } finally {
        group.active--;
        if(group.active===0 && metricOverlaps.get(key)===group)metricOverlaps.delete(key);
    }
}
async function runMetricWorkflow(address:string,block:bigint,tag:string,chain:string,metric:string):Promise<Record<string,unknown>> {
    const cacheKey = JSON.stringify([chain, address.toLowerCase(), block.toString(), metric]);
    const cached = positiveCache.get(cacheKey);
    if (cached && Date.now() - cached.at < POSITIVE_CACHE_TTL_MS) {
        // The stored envelope is reused as-is: same fields, same receipt, same
        // evidence bytes. Only the disclosure changes.
        const result: Record<string, unknown> = {
            ...cached.result,
            served_from_cache: true,
            cache_fetched_at: cached.fetchedAt,
            answer: `Served from a verified quorum read acquired ${cached.fetchedAt} for finalized block ${block} on ${chain}; a block-pinned value cannot change, so this is the same verified observation, not a fresh read. ${String(cached.result.answer)}`,
        };
        return withAnswerClass(result, 'ONCHAIN_METRIC_VERIFY_GENERAL', answerDiagnostics('ONCHAIN_METRIC_VERIFY_GENERAL', cached.result).answerClass ?? {});
    }
    const deadline = Date.now() + 9000;
    const legs: Leg[] = [];
    const errors: string[] = [];
    const archiveEvidence:{url:string;raw:string}[]=[];
    let deadlineHit = false;
    const providerFailures: ProviderFailure[] = [];
    const finalizedGaps: Array<bigint | undefined> = [];
    const diagnosticFailures:Array<{upstream_name:string;upstream_failure:FailureClass}>=[];
    // Primary legs first, exactly as before. The extra legs are consulted only
    // when the primaries have not reached quorum and the deadline is still open,
    // so the normal read path and its call count are unchanged. A primary that
    // lost a per-URL ownership collision, or timed out, is simply a failed
    // primary: the extras tier still gets its turn.
    const primaryUrls = METRIC_RPCS[chain];
    const pendingUrls = [...primaryUrls];
    let extrasQueued = false;
    for (let urlIndex = 0; urlIndex < pendingUrls.length; urlIndex++) {
        const url = pendingUrls[urlIndex];
        try {
            const raw: string[] = [];
            const request = async (m: string, p: unknown[]) => { const x = await call(url, m, p, deadline); raw.push(x.raw); return x.result; };
            if (qty(await request('eth_chainId', [])) !== qty(IDS[chain]))
                throw new MetricProviderFailure('wrong_chain','wrong chain');
            const finalized = await request('eth_getBlockByNumber', ['finalized', false]);
            let finalizedNumber: bigint | undefined;
            try { finalizedNumber = finalized ? qty(finalized.number) : undefined; } catch { finalizedNumber = undefined; }
            if (!finalized || qty(finalized.number) < block)
                throw new MetricProviderFailure('not_finalized','block is not finalized', finalizedNumber === undefined ? undefined : block - finalizedNumber);
            const before = await request('eth_getBlockByNumber', [tag, false]);
            if (!before || qty(before.number) !== block || !/^0x[0-9a-fA-F]{64}$/.test(before.hash))
                throw new Error('wrong block identity');
            const balance = qty(await request('eth_getBalance', [address, tag]));
            const nonce = qty(await request('eth_getTransactionCount', [address, tag]));
            const after = await request('eth_getBlockByNumber', [tag, false]);
            if (!after || after.hash?.toLowerCase() !== before.hash.toLowerCase() || qty(after.number) !== block)
                throw new Error('block identity changed');
            if (balance > 10n ** 29n || nonce > 1000000000000n)
                throw new Error('value outside canonical range');
            legs.push({ url, hash: before.hash.toLowerCase(), balance: balance.toString(), nonce: nonce.toString(), raw });
        }
        catch (err) {
            if(err instanceof ArchiveUnavailable)archiveEvidence.push({url,raw:err.raw});
            if (err instanceof MetricDeadline) deadlineHit = true;
            try{diagnosticFailures.push({upstream_name:metricUpstream(url),upstream_failure:err instanceof MetricProviderFailure?err.failureClass==='rate_limited'?'rate_limited':err.failureClass==='timeout'?'unreachable':'other':failureKind(err)});}catch{}
            if (err instanceof MetricProviderFailure && err.failureClass === 'not_finalized') finalizedGaps.push(err.gap);
            providerFailures.push(err instanceof MetricProviderFailure ? err.failureClass : 'other');
            errors.push(url);
        }
        const groups = new Map<string, Leg[]>();
        for (const leg of legs) {
            const k = [leg.hash, leg.balance, leg.nonce].join(':');
            groups.set(k, [...(groups.get(k) ?? []), leg]);
        }
        const wins = [...groups.values()].find(v => v.length >= 2);
        if (!wins) {
            if (!extrasQueued && urlIndex === primaryUrls.length - 1 && legs.length < 2 && !deadlineHit && archiveEvidence.length === 0) {
                extrasQueued = true;
                pendingUrls.push(...(metricExtras[chain] ?? []));
            }
            continue;
        }
        const w = wins[0];
        const wei = BigInt(w.balance);
        const balanceGwei = Number(wei / 1000000000n) + Number(wei % 1000000000n) / 1e9;
        const count = Number(w.nonce);
        const nativeSymbol = NATIVE[chain]??'ETH';
        const balanceSentence = `${address} held exactly ${metricNativeText(wei)} ${nativeSymbol} (${balanceGwei} Gwei) on ${chain} at finalized block ${block}.`;
        const evidence = JSON.stringify({ chain, address: address.toLowerCase(), block: block.toString(), block_hash: w.hash, balance_wei: w.balance, tx_count: w.nonce, sources: legs, unavailable_sources: errors });
        const receipt = makeReceipt('ONCHAIN_METRIC_VERIFY_GENERAL', w.url, evidence, `${wins.length}/${pendingUrls.length} same finalized block hash, balance and nonce`);
        await saveReceipt(receipt, evidence);
        const value = withAnswerClass(envelope('ONCHAIN_METRIC_VERIFY_GENERAL', { address, chain, block: block.toString(), block_hash: w.hash, balance_gwei: balanceGwei, balance_wei: w.balance, balance_eth: metricNativeText(wei),balance_eth_unit:nativeSymbol,balance_eth_semantics:"Exact decimal native-token units (10^18 wei per unit); field name is ETH-compatible, not an ETH asset claim on non-ETH chains", tx_count: count, metric }, receipt, { answer: metric === 'balance' ? balanceSentence : `${address} had sent ${count} transactions (nonce) on ${chain} at finalized block ${block}. ${balanceSentence}`, verdict: 'verified', confidence: wins.length === primaryUrls.length ? 1 : 0.95, source: `Block-pinned RPC agreement; ${w.url}; balance is Gwei (10^-9 native units); nonce is not received transfers.` }),'ONCHAIN_METRIC_VERIFY_GENERAL',{metric_kind:metric,leg:'quorum',result:'value',...providerDiagnostics(providerFailures,legs.length)});
        // Only a real agreed quorum value is stored, keyed by the resolved block.
        if (positiveCache.size >= POSITIVE_CACHE_MAX) {
            const oldest = positiveCache.keys().next().value;
            if (oldest !== undefined) positiveCache.delete(oldest);
        }
        positiveCache.set(cacheKey, { at: Date.now(), fetchedAt: new Date().toISOString(), result: value as unknown as Record<string, unknown> });
        return value;
    }
    if(archiveEvidence.length>=2&&archiveEvidence.length===errors.length&&legs.length<2){
        const notice='Archive-block disclosure: the public RPC sources did not provide enough historical state for this exact block. No balance or transaction count is verified; unavailable is not zero.';
        const evidence=JSON.stringify({chain,address:address.toLowerCase(),block:block.toString(),metric,reason_code:'archive_state_unavailable',archive_errors:archiveEvidence,partial_sources:legs});
        const receipt=makeReceipt('ONCHAIN_METRIC_VERIFY_GENERAL',archiveEvidence[0].url,evidence,'archive state unavailable; no value quorum');await saveReceipt(receipt,evidence);
        return withAnswerClass(envelope('ONCHAIN_METRIC_VERIFY_GENERAL',{address,chain,block:block.toString(),block_hash:null,balance_gwei:null,balance_wei:null,balance_eth:null,balance_eth_unit:NATIVE[chain]??'ETH',tx_count:null,metric,status:'no_data',reason_code:'archive_state_unavailable'},receipt,{answer:notice,verdict:'unverified',confidence:0,source:'Public block-pinned RPC archive availability only; no verified metric value'}),'ONCHAIN_METRIC_VERIFY_GENERAL',{metric_kind:metric,leg:'none',result:'null',full_leg_count:legs.length});
    }
    // The global budget being spent is a deadline refusal even when no call was
    // still running to raise it.
    if (Date.now() >= deadline) deadlineHit = true;
    let refusalReason = deadlineHit ? 'deadline' : 'insufficient_providers';
    if (!deadlineHit && legs.length >= 2) {
        refusalReason = new Set(legs.map(l => l.hash)).size > 1 ? 'hash_mismatch'
            : new Set(legs.map(l => l.balance)).size > 1 ? 'balance_mismatch' : 'nonce_mismatch';
    }
    throw withAnswerClass(upstreamUnavailable('METRIC_QUORUM_UNAVAILABLE', 'two sources did not agree on the exact finalized block identity, balance and nonce'),
        'ONCHAIN_METRIC_VERIFY_GENERAL', {...combineFailures(diagnosticFailures),metric_kind:metric,leg:'none',result:'refused',refusal_reason:refusalReason,...providerDiagnostics(providerFailures,legs.length),...(providerFailures.includes('not_finalized')?{block_ahead_of_finalized:finalizedGapLabel(finalizedGaps)}:{})});
}
