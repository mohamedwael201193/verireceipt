import {markFailure,failureKind,combineFailures,metricUpstream,type FailureClass} from '../core/upstreamFailureDiagnostics';
import {answerDiagnostics,withAnswerClass} from "../core/answerClass";
import { envelope, makeReceipt, unstoredReceipt } from '../core/receipt';
import { saveReceipt } from '../core/storage';
import { CHAIN_RPCS } from '../config/chains';
import { normalizeChain } from './txLookup';
import { canonicalChain } from '../core/chainIdentity';
import { ADDRESS_RE } from './tokenContracts';
import {queryFallback} from '../core/queryFallback';
import {param, missingParamAnswer, unusableParamAnswer, unmeasuredAnswer} from '../core/params';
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
// The names a caller actually sends for a chain we can measure. Every entry maps to
// a chain in IDS with a real RPC set; a name with no measurable chain behind it is
// never mapped onto one, because answering for the wrong chain is worse than a
// limitation.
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
async function call(url: string, method: string, params: unknown[], deadline: number, onContact?: () => void): Promise<{
    result: any;
    raw: string;
}> {
    if (activeMetricCalls.has(url) || activeMetricCalls.size >= 16) throw Error('metric source capacity unavailable');
    if (Date.now() >= deadline) throw new MetricDeadline('metric deadline');
    activeMetricCalls.add(url);
    // Both guards have passed, so this source is about to be asked: the only place a poll can be counted from.
    // Counting anywhere earlier reports sources the deadline or the capacity guard turned away before any
    // request left this process.
    onContact?.();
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
export const INTENT = 'ONCHAIN_METRIC_VERIFY_GENERAL';
// A block word is not a block number: these are the words a caller uses for the
// head, and each one resolves to the finalized head this read derives.
const LATEST_BLOCK_WORDS = new Set(['latest', 'finalized', 'head', 'newest', 'now', 'current']);
const MAX_BLOCK = 1000000000000n;
type BlockSpec = { kind: 'explicit'; block: bigint } | { kind: 'latest' };
// Every field a caller reads for a result stays present and null when nothing was
// measured: unknown is not zero, and a refusal is not an answer.
function noValue(over: Record<string, unknown> = {}): Record<string, unknown> {
    // The unit belongs to the chain being read, and this is the line that sets it for every limitation and
    // every unmeasured answer: a bsc refusal is BNB, not ETH. (Line 431's archive envelope already took the
    // unit from NATIVE and was never the defect; a fix aimed there would edit working code and leave this
    // one saying ETH.)
    const unitChain = typeof over.chain === 'string' ? over.chain : null;
    return {address: null, chain: null, block: null, block_source: null, block_hash: null,
        balance_gwei: null, balance_wei: null, balance_eth: null,
        balance_eth_unit: unitChain === null ? 'ETH' : NATIVE[unitChain] ?? 'ETH',
        tx_count: null, metric: null, status: 'no_data', ...over};
}
/** The lowest finalized head any source reports. Every source is at or past it, so a
 * read pinned there can still reach quorum; null when no source answered at all. */
async function resolveFinalizedHead(chain: string, deadline: number): Promise<{ block: bigint; sources: number } | null> {
    const urls = [...(METRIC_RPCS[chain] ?? []), ...(metricExtras[chain] ?? [])].slice(0, 5);
    const settled = await Promise.allSettled(urls.map(async url => {
        const r = await call(url, 'eth_getBlockByNumber', ['finalized', false], deadline);
        if (!r.result) throw new Error('no finalized head');
        return qty(r.result.number);
    }));
    const heads = settled.flatMap(s => s.status === 'fulfilled' ? [s.value] : []);
    if (!heads.length) return null;
    return {block: heads.reduce((a, b) => (b < a ? b : a)), sources: heads.length};
}
export async function handleOnchainMetric(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
    query = metricQueryFallback(query);
    const address = param(query, 'address', 'wallet', 'addr', 'account', 'wallet_address')?.trim();
    if (!address)
        return missingParamAnswer(INTENT, 'address', ['address', 'wallet', 'addr', 'account'],
            'send the wallet address as 0x followed by 40 hex characters', noValue());
    if (!ADDRESS_RE.test(address))
        return unusableParamAnswer(INTENT, 'address', 'one EVM address: 0x followed by 40 hex characters',
            'no address was read, so nothing was measured; send exactly one address', noValue());
    const rawChain = param(query, 'chain', 'network');
    const chainName = (rawChain ?? 'ethereum').trim().toLowerCase();
    const chain = canonicalChain(chainName);
    if (!chain || !IDS[chain])
        return unusableParamAnswer(INTENT, 'chain', `one of ${Object.keys(IDS).join(', ')}`,
            'no chain was read, so nothing was measured', noValue({address}));
    const metric = normalizeMetric(param(query, 'metric', 'metric_kind') ?? 'balance');
    if (metric === null)
        return unusableParamAnswer(INTENT, 'metric', 'balance or tx_count',
            'no metric was read, so nothing was measured', noValue({address, chain}));
    const rawBlock = param(query, 'block', 'block_number', 'blocknumber', 'at_block')?.trim();
    let spec: BlockSpec;
    if (!rawBlock || LATEST_BLOCK_WORDS.has(rawBlock.toLowerCase())) spec = {kind: 'latest'};
    else if (/^\d{1,13}$/.test(rawBlock) && BigInt(rawBlock) <= MAX_BLOCK) spec = {kind: 'explicit', block: BigInt(rawBlock)};
    else
        return unusableParamAnswer(INTENT, 'block', 'a block number from 0 to 1000000000000, or latest',
            'no block was read, so nothing was measured; omit the block to read the finalized head',
            noValue({address, chain, metric}));
    // An omitted block is the common shape: derive the finalized head, name it in
    // the answer, and run the same block-pinned quorum at that number.
    const readDeadline = Date.now() + 9000;
    let block: bigint;
    let blockSource: 'explicit' | 'derived_finalized_head';
    if (spec.kind === 'explicit') {
        block = spec.block;
        blockSource = 'explicit';
    } else {
        // The head probe and the read share one budget, so a derived request can
        // never take longer than the explicit one.
        const head = await resolveFinalizedHead(chain, Math.min(readDeadline, Date.now() + 3000));
        if (!head)
            return unmeasuredAnswer(INTENT, 'HEAD_UNAVAILABLE',
                'no public RPC source returned a finalized head, so no block could be derived and no balance or transaction count was measured',
                noValue({address, chain, metric}));
        block = head.block;
        blockSource = 'derived_finalized_head';
    }
    // The in-flight key carries the block source for the same reason the positive
    // cache key does: a joiner must never inherit the leader's provenance.
    const key=JSON.stringify([address.toLowerCase(),block.toString(),chain,metric,blockSource]);
    const group=metricOverlaps.get(key)??{active:0,sawOverlap:false};
    if(group.active>0)group.sawOverlap=true;
    group.active++;
    metricOverlaps.set(key,group);
    try {
        // One workflow per identical question: a burst shares the read.
        let work = metricInflight.get(key);
        const joined = work !== undefined;
        if (!work) {
            work = runMetricWorkflow(address,block,chain,metric,blockSource,blockSource==='derived_finalized_head'?readDeadline:undefined);
            metricInflight.set(key, work);
            const owned = work;
            const release = () => { if (metricInflight.get(key) === owned) metricInflight.delete(key); };
            void owned.then(release, release);
        }
        const result=await work;
        return withAnswerClass({...result},INTENT,{
            ...answerDiagnostics(INTENT,result).answerClass,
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
        const inherited=answerDiagnostics(INTENT,err).answerClass;
        if(failure && typeof failure==='object')withAnswerClass(failure,INTENT,{
            ...inherited,
            concurrent_identical_in_flight:group.sawOverlap?'some':'none',
        });
        throw failure;
    } finally {
        group.active--;
        if(group.active===0 && metricOverlaps.get(key)===group)metricOverlaps.delete(key);
    }
}
async function runMetricWorkflow(address:string,block:bigint,chain:string,metric:string,blockSource:'explicit'|'derived_finalized_head',sharedDeadline?:number):Promise<Record<string,unknown>> {
    const tag = '0x' + block.toString(16);
    // The source of the block is part of the identity: a derived read and an
    // explicit read at the same number are different questions, and the stored
    // envelope names which one it answered.
    const limitation = (reasonCode: string, status: string, notice: string, fields: Record<string, unknown>, evidenceExtra: Record<string, unknown>, refusalReason?: string) => {
        const evidence = JSON.stringify({chain, address: address.toLowerCase(), block: block.toString(), metric, reason_code: reasonCode, ...evidenceExtra});
        const receipt = makeReceipt(INTENT, `local:${reasonCode.toLowerCase()}`, evidence, notice);
        const served = unstoredReceipt(receipt);
        return withAnswerClass(envelope(INTENT,
            noValue({address, chain, block: block.toString(), block_source: blockSource, metric, measured: false,
                status, reason_code: reasonCode, reason: notice, receipt_stored: false, ...fields}),
            served as unknown as typeof receipt,
            {answer: notice, verdict: 'unverified', confidence: 0,
                source: `block-pinned RPC agreement only; ${legs.length} of ${pendingUrls.length} sources produced a leg; no verified value`}),
            INTENT, {...combineFailures(diagnosticFailures), metric_kind: metric, leg: 'none', result: 'refused', refusal_reason: refusalReason ?? limitationReason,
                ...providerDiagnostics(providerFailures, legs.length),
                ...(providerFailures.includes('not_finalized') ? {block_ahead_of_finalized: finalizedGapLabel(finalizedGaps)} : {})});
    };

    const cacheKey = JSON.stringify([chain, address.toLowerCase(), block.toString(), metric, blockSource]);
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
    // One budget for the whole read: a derived head that spent part of it leaves
    // the rest to the quorum rather than starting a second clock.
    const deadline = sharedDeadline ?? Date.now() + 9000;
    const legs: Leg[] = [];
    const errors: string[] = [];
    const archiveEvidence:{url:string;raw:string}[]=[];
    let deadlineHit = false;
    const providerFailures: ProviderFailure[] = [];
    const finalizedGaps: Array<bigint | undefined> = [];
    const finalizedHeads: Array<bigint | undefined> = [];
    const diagnosticFailures:Array<{upstream_name:string;upstream_failure:FailureClass}>=[];
    // Primary legs first, exactly as before. The extra legs are consulted only
    // when the primaries have not reached quorum and the deadline is still open,
    // so the normal read path and its call count are unchanged. A primary that
    // lost a per-URL ownership collision, or timed out, is simply a failed
    // primary: the extras tier still gets its turn.
    const primaryUrls = METRIC_RPCS[chain];
    const pendingUrls = [...primaryUrls];
    let extrasQueued = false;
    // What was actually polled. pendingUrls is the configured list and grows when the extras are queued, so
    // reporting its length claimed sources we never asked: the bsc replay answered "0 of 3" while exactly two
    // URLs had been requested.
    let attempted = 0;
    for (let urlIndex = 0; urlIndex < pendingUrls.length; urlIndex++) {
        const url = pendingUrls[urlIndex];
        // Counted inside call(), after its capacity and deadline guards and immediately before the request goes
        // out. Counting at the top of the iteration counts URLs the loop walked to, which is not the same thing:
        // once the budget is spent the loop still visits every queued URL and every one of them throws before
        // any fetch, so a top-of-loop counter reports sources that were never asked.
        let contacted = false;
        try {
            const raw: string[] = [];
            const request = async (m: string, p: unknown[]) => { const x = await call(url, m, p, deadline, () => { if (!contacted) { contacted = true; attempted++; } }); raw.push(x.raw); return x.result; };
            if (qty(await request('eth_chainId', [])) !== qty(IDS[chain]))
                throw new MetricProviderFailure('wrong_chain','wrong chain');
            const finalized = await request('eth_getBlockByNumber', ['finalized', false]);
            let finalizedNumber: bigint | undefined;
            try { finalizedNumber = finalized ? qty(finalized.number) : undefined; } catch { finalizedNumber = undefined; }
            finalizedHeads.push(finalizedNumber);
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
            // Archive errors used to suppress the third opinion entirely: `archiveEvidence.length === 0` meant
            // that two primaries answering "missing trie node" were exactly the case where the extras were
            // never asked, which is the one case they exist for. A source that could not serve the block is a
            // reason to ask another, not a reason to stop asking.
            if (!extrasQueued && urlIndex === primaryUrls.length - 1 && legs.length < 2 && !deadlineHit) {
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
        const derived = blockSource === 'derived_finalized_head';
        const balanceSentence = `${address} held exactly ${metricNativeText(wei)} ${nativeSymbol} (${balanceGwei} Gwei) on ${chain} at finalized block ${block}${derived ? ', the head this read derived because the request named no block' : ''}.`;
        const evidence = JSON.stringify({ chain, address: address.toLowerCase(), block: block.toString(), block_hash: w.hash, balance_wei: w.balance, tx_count: w.nonce, sources: legs, unavailable_sources: errors });
        const receipt = makeReceipt('ONCHAIN_METRIC_VERIFY_GENERAL', w.url, evidence, `${wins.length}/${pendingUrls.length} same finalized block hash, balance and nonce`);
        try { await saveReceipt(receipt, evidence); }
        catch {
            // The value was measured but cannot be evidenced: answer with the
            // limitation rather than losing it to a 5xx, which the node counts as
            // no answer at all.
            return limitation('RECEIPT_PERSIST_FAILED', 'unavailable',
                `The value was read at finalized block ${block} on ${chain} but could not be stored as evidence, so no value is claimed for it. Unavailable is not zero.`,
                {}, { provider_failures: providerFailures }, 'receipt_persist_failed');
        }
        const value = withAnswerClass(envelope('ONCHAIN_METRIC_VERIFY_GENERAL', { address, chain, block: block.toString(), block_source: blockSource, block_hash: w.hash, balance_gwei: balanceGwei, balance_wei: w.balance, balance_eth: metricNativeText(wei),balance_eth_unit:nativeSymbol,balance_eth_semantics:"Exact decimal native-token units (10^18 wei per unit); field name is ETH-compatible, not an ETH asset claim on non-ETH chains", tx_count: count, metric }, receipt, { answer: metric === 'balance' ? balanceSentence : `${address} had sent ${count} transactions (nonce) on ${chain} at finalized block ${block}${derived ? ', the head this read derived because the request named no block' : ''}. ${balanceSentence}`, verdict: 'verified', confidence: wins.length === primaryUrls.length ? 1 : 0.95, source: `Block-pinned RPC agreement; ${w.url}; balance is Gwei (10^-9 native units); nonce is not received transfers.` }),'ONCHAIN_METRIC_VERIFY_GENERAL',{metric_kind:metric,leg:'quorum',result:'value',...providerDiagnostics(providerFailures,legs.length)});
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
        const receipt=makeReceipt('ONCHAIN_METRIC_VERIFY_GENERAL',archiveEvidence[0].url,evidence,'archive state unavailable; no value quorum');
        try{await saveReceipt(receipt,evidence);}catch{return limitation('RECEIPT_PERSIST_FAILED','unavailable',`The archive-state limitation at block ${block} on ${chain} could not be stored as evidence, so no value is claimed. Unavailable is not zero.`,{}, {provider_failures: providerFailures}, 'receipt_persist_failed');}
        return withAnswerClass(envelope('ONCHAIN_METRIC_VERIFY_GENERAL',{address,chain,block:block.toString(),block_source:blockSource,block_hash:null,balance_gwei:null,balance_wei:null,balance_eth:null,balance_eth_unit:NATIVE[chain]??'ETH',tx_count:null,metric,status:'no_data',reason_code:'archive_state_unavailable'},receipt,{answer:notice,verdict:'unverified',confidence:0,source:'Public block-pinned RPC archive availability only; no verified metric value'}),'ONCHAIN_METRIC_VERIFY_GENERAL',{metric_kind:metric,leg:'none',result:'null',full_leg_count:legs.length});
    }
    // A 5xx is indistinguishable from being down to the caller, and two epochs of
    // that disqualifies the intent, so a read that did not reach agreement answers
    // with what limited it. Nothing here is dressed as a measurement: the fields
    // stay null, the verdict stays unverified, and no receipt row is written.
    if (Date.now() >= deadline) deadlineHit = true;
    const limitationReason = deadlineHit ? 'deadline'
        : legs.length >= 2 ? (new Set(legs.map(l => l.hash)).size > 1 ? 'hash_mismatch'
            : new Set(legs.map(l => l.balance)).size > 1 ? 'balance_mismatch' : 'nonce_mismatch')
        : providerFailures.length > 0 && providerFailures.every(f => f === 'not_finalized') ? 'block_not_finalized'
        : 'insufficient_providers';
    // A requested block past the highest finalized head any primary reported cannot
    // exist in finalized state at any source. That is decided on the heads alone,
    // before any value leg is judged, so a mix of other failures (an unreachable
    // primary, a timeout) cannot hide it behind a generic quorum refusal. The head
    // is named so the caller can retry at a block that exists.
    const heads = finalizedHeads.filter((h): h is bigint => typeof h === 'bigint');
    const head = heads.length ? heads.reduce((a, b) => (b > a ? b : a)) : null;
    if (head !== null && block > head) {
        return limitation('BLOCK_NOT_FINALIZED', 'no_data',
            `Block ${block} is ahead of the finalized head the sources reported (${head}), so no source holds finalized state at that block and no balance or transaction count was measured there. Unavailable is not zero.`,
            {finalized_head: head.toString()},
            {finalized_heads: heads.map(h => h.toString()), provider_failures: providerFailures});
    }
    if (limitationReason === 'block_not_finalized') {
        // Two different situations reach this point, and only one of them is a
        // head nobody could read. Providers lag at different heights, so a block
        // one source already holds can still be missing from the others; saying
        // "no source returned a readable finalized head" there would deny heads
        // this same response reports, so the sentence and the field split on it.
        return limitation('BLOCK_NOT_FINALIZED', 'no_data',
            head === null
                ? `Block ${block} could not be confirmed finalized: no source returned a readable finalized head, so no balance or transaction count is measured there. Unavailable is not zero.`
                : `Block ${block} was not confirmed: the sources reported finalized heads up to ${head}, and fewer than two of them returned a block at ${block}, so no balance or transaction count is claimed. Unavailable is not zero.`,
            {finalized_head: head === null ? null : head.toString()},
            {finalized_heads: heads.map(h => h.toString()), provider_failures: providerFailures});
    }
    const answered = legs.length;
    // The refusal sentence has to name the failures that happened rather than a count of sources that did not
    // produce a leg: "0 of 3 answered" was false twice over on the bsc replay, where two sources answered with
    // archive errors and the third was never asked, and it hides a wrong-chain answer behind an archive claim.
    const archiveCount = archiveEvidence.length;
    const wrongChainCount = providerFailures.filter(f => f === 'wrong_chain').length;
    const otherFailureCount = Math.max(0, errors.length - archiveCount - wrongChainCount);
    const failureMix: string[] = [];
    if (archiveCount > 0) failureMix.push(`${archiveCount} returned an archive-state error`);
    if (wrongChainCount > 0) failureMix.push(`${wrongChainCount} answered about a different chain`);
    if (otherFailureCount > 0) failureMix.push(`${otherFailureCount} failed for another reason`);
    const mixText = failureMix.length ? ` (${failureMix.join(', ')})` : '';
    const answeredText = answered === 0
        ? `no source returned a value${mixText}`
        : answered === 1
            ? `one source returned a value and no second source agreed${mixText}`
            : `${answered} of ${attempted} sources returned a value and none agreed${mixText}`;
    const notices: Record<string, string> = {
        deadline: `No verified value was measured for this address at block ${block} on ${chain}: the read did not finish inside its time budget, and ${answered} of ${attempted} sources asked produced a leg. No two-source agreement was reached and no value is claimed. Unavailable is not zero.`,
        insufficient_providers: `No verified value was measured for this address at block ${block} on ${chain}: of ${attempted} sources asked, ${answeredText}. No two-source agreement was reached and no value is claimed. Unavailable is not zero.`,
        hash_mismatch: `No verified value was measured for this address at block ${block} on ${chain}: the sources that answered returned different block identities for that block, so no two-source agreement was reached. Unavailable is not zero.`,
        balance_mismatch: `No verified value was measured for this address at block ${block} on ${chain}: the sources that answered agreed on the block but reported different balances, so no value is claimed. Unavailable is not zero.`,
        nonce_mismatch: `No verified value was measured for this address at block ${block} on ${chain}: the sources that answered agreed on the block and the balance but reported different transaction counts, so no value is claimed. Unavailable is not zero.`,
    };
    return limitation('METRIC_QUORUM_UNAVAILABLE', 'unavailable', notices[limitationReason] ?? notices.insufficient_providers,
        {sources_answered: answered, sources_attempted: attempted,
            distinct_block_identities: new Set(legs.map(l => l.hash)).size},
        {legs: legs.map(l => ({url: l.url, hash: l.hash, balance: l.balance, nonce: l.nonce})),
            unavailable_sources: errors, provider_failures: providerFailures});
}
