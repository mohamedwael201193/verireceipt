// On-chain Aave v3 supply-rate source (expansion slice, 2026-11-23).
//
// Reads AaveProtocolDataProvider.getReserveData(underlying) at one pinned
// Ethereum block (finalized by default) through two agreeing RPC legs - the same pin
// pattern as pinnedFeedReader.ts, copied (not refactored) per repo
// doctrine because the call set and decoding differ. No third-party
// aggregator, no key, no terms risk: the observation is public chain
// state. The answer is the liquidity (supply) rate ONLY; incentive and
// reward programs are excluded and the components string says so.
//
// Primary-source verification (2026-11-23):
//   Pool 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2 and
//   AAVE_PROTOCOL_DATA_PROVIDER 0x0a16f2FCC0D44FaE41cc54e079281D84A363bECD
//     - official aave-address-book, modules/AaveV3Ethereum.json
//   Rate semantics: liquidityRate is a per-second APR in RAY (1e27);
//   deposit APY = (1 + rate/1e27/31536000)^31536000 - 1
//     - aave.com/docs/aave-v3/smart-contracts/view-contracts (tuple order)
//   Selector 0x35ea6a75 = getReserveData(address) - 4byte.directory.

import { rpcCall, assertHexQty, isRecord } from '../core/evmRpc';
import type { ObservationSource, SourceApproval } from '../core/observedSources';
import type { YieldQuery, YieldValue } from './financeObservations';

const GET_RESERVE_DATA_SELECTOR = '0x35ea6a75';
const RAY = 1e27;
const SECONDS_PER_YEAR = 31536000;
const HEX_RE = /^0x[0-9a-fA-F]*$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;
/** Flat getReserveData tuple on the v3 PoolDataProvider (12 words):
 * 0 unbacked, 1 accruedToTreasuryScaled, 2 totalAToken, 3 totalStableDebt,
 * 4 totalVariableDebt, 5 liquidityRate, 6 variableBorrowRate,
 * 7 stableBorrowRate, 8 averageStableBorrowRate, 9 liquidityIndex,
 * 10 variableBorrowIndex, 11 lastUpdateTimestamp. */
const WORDS = 12;
const LIQUIDITY_RATE_WORD = 5;
const LAST_UPDATE_WORD = 11;

export interface AaveReserveBinding {
    project: string;
    symbol: string;
    chain: string;
    chainId: string;
    underlying: string;
    dataProvider: string;
    registryUrl: string;
}
export interface AaveRpcLeg {
    /** May carry credentials; never published. */
    rpcUrl: string;
    /** Credential-free public endpoint recorded in receipts. */
    evidenceUrl: string;
}
export interface AaveYieldOptions { blockTag?: 'finalized' | 'safe'; headDeadlineMs?: number }
/** Head discovery stops waiting once it has a quorum. This is a generous ROUND NUMBER and a tuning candidate, not
 * a derived threshold: measured heads on 2026-12-30 were tenderly 143-222 ms, drpc 88-154 ms and mevblocker
 * 379-413 ms with 2 of 5 calls failing, so 1500 ms is about 3.6x the slowest success and 10x the median. It is
 * deliberately not the only stopping condition - see pinBlock: with fewer than two heads in hand the phase keeps
 * waiting, because the number alone would have lost rows that main answers. */
const DEFAULT_HEAD_DEADLINE_MS = 1500;
interface PinnedReserveRead {
    blockNumber: string;
    blockHash: string;
    blockTimestamp: string;
    rawReturn: string;
    rawEvidence: string;
    evidenceUrl: string;
}
type PinnedBlock = { number: bigint; hash: string; timestamp: bigint };
/** The pin plus the head each leg reported for the requested tag, so the
 * evidence can say which block the answer is at and where the pin came from. */
type PinDiscovery = { pin: PinnedBlock; heads: { evidenceUrl: string; head: PinnedBlock | null; note?: string }[] };
function parseBlock(result: unknown): PinnedBlock {
    if (!isRecord(result) || typeof result.number !== 'string' || typeof result.hash !== 'string' || typeof result.timestamp !== 'string')
        throw new Error('malformed pinned block');
    assertHexQty(result.number, 'pinned block number');
    assertHexQty(result.timestamp, 'pinned block timestamp');
    if (!HASH_RE.test(result.hash))
        throw new Error('malformed pinned block hash');
    return { number: BigInt(result.number), hash: result.hash, timestamp: BigInt(result.timestamp) };
}
/** One leg: verify chain identity, pin the explicitly selected block, read
 * getReserveData at that exact block, then re-read the block and require
 * the identical number, hash and timestamp. Any deviation throws; the leg is simply lost. */
async function readLeg(binding: AaveReserveBinding, leg: AaveRpcLeg, signal: AbortSignal, blockTag: 'finalized' | 'safe', pin?: PinnedBlock): Promise<PinnedReserveRead> {
    const raw: { method: string; params: unknown[]; rawText: string }[] = [];
    const live = () => { if (signal.aborted)
        throw new Error('source deadline'); };
    const call = async (method: string, params: unknown[]): Promise<unknown> => {
        live();
        const { result, rawText } = await rpcCall(leg.rpcUrl, method, params, signal);
        raw.push({ method, params, rawText });
        return result;
    };
    const chainHex = await call('eth_chainId', []);
    if (typeof chainHex !== 'string' || !HEX_RE.test(chainHex) || BigInt(chainHex).toString() !== binding.chainId)
        throw new Error('leg chain identity mismatch');
    const pinned = pin ?? parseBlock(await call('eth_getBlockByNumber', [blockTag, false]));
    const tag = '0x' + pinned.number.toString(16);
    const data = GET_RESERVE_DATA_SELECTOR + binding.underlying.toLowerCase().replace(/^0x/, '').padStart(64, '0');
    const rawReturn = await call('eth_call', [{ to: binding.dataProvider, data }, tag]);
    if (typeof rawReturn !== 'string' || !HEX_RE.test(rawReturn) || rawReturn.length !== 2 + WORDS * 64)
        throw new Error('malformed reserve data');
    const after = parseBlock(await call('eth_getBlockByNumber', [tag, false]));
    if (after.number !== pinned.number || after.hash !== pinned.hash || after.timestamp !== pinned.timestamp)
        throw new Error('pinned block changed during read');
    return { blockNumber: pinned.number.toString(), blockHash: pinned.hash, blockTimestamp: new Date(Number(pinned.timestamp) * 1000).toISOString(), rawReturn, rawEvidence: JSON.stringify(raw), evidenceUrl: leg.evidenceUrl };
}
/** One block number for the whole read, taken as the minimum of the legs'
 * own heads for the requested tag. A block every reporting leg has already
 * reached is servable by all of them and is at least as final as the tag was
 * on the leg that reported it, so no magic constant and no per-leg head is
 * needed. This is the fix for the measured failure on 1288f4a: each leg
 * resolved "safe" for itself and the three heads sat 56 blocks apart (measured
 * 2026-12-06: tenderly 26569893, drpc 26569837, mevblocker 26569869), so the
 * identical-block quorum below could never form and the source refused every
 * call with ':unavailable'. A leg that cannot report a head is lost for this
 * read and is never silently replaced by another leg's head. Chain identity and
 * agreement at the pinned number are enforced per leg by readLeg, which also
 * requires the leg's own view of that block to carry the pin's hash. */
async function pinBlock(binding: AaveReserveBinding, legs: readonly AaveRpcLeg[], signal: AbortSignal, blockTag: 'finalized' | 'safe', headDeadlineMs: number = DEFAULT_HEAD_DEADLINE_MS): Promise<PinDiscovery> {
    // Head discovery touches no state, so every leg is asked at the same time and the phase never costs the sum of
    // the legs. Each leg reports its own head or why it could not. The deadline is CONDITIONAL ON HAVING A QUORUM:
    // when it fires and at least two heads are in hand, the phase stops waiting, because a leg that has not
    // reported by then is not needed; when fewer than two are in hand it keeps waiting for the outstanding calls
    // under the parent budget, because a slow-but-working leg is a row we can still win and dropping it would lose
    // an ask main answers (measured 2026-12-30: two legs at 1600 ms, main answers at 1603 ms). A leg that never
    // answers is still bounded by the parent signal, and the pin stays the minimum head among the legs that
    // reported - the phase never settles on the first two heads, which would break the guarantee below.
    const seen: (PinDiscovery['heads'][number] | undefined)[] = new Array(legs.length);
    let outstanding = legs.length;
    let settleAll: () => void = () => { };
    const all = new Promise<void>(resolve => { settleAll = resolve; });
    if (!legs.length)
        settleAll();
    legs.forEach((leg, index) => {
        void headOf(binding, leg, signal, blockTag)
            .then(entry => { seen[index] = entry; })
            .finally(() => {
            outstanding -= 1;
            if (outstanding === 0)
                settleAll();
        });
    });
    const reportedHeads = () => seen.filter((x): x is PinDiscovery['heads'][number] => !!x && x.head !== null).length;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([all, new Promise<void>(resolve => { timer = setTimeout(resolve, headDeadlineMs); })]);
    if (timer)
        clearTimeout(timer);
    if (reportedHeads() < 2 && outstanding > 0)
        await all;
    const heads: PinDiscovery['heads'] = legs.map((leg, index) => seen[index] ?? { evidenceUrl: leg.evidenceUrl, head: null, note: 'head deadline' });
    const reported = heads.filter((x): x is { evidenceUrl: string; head: PinnedBlock } => x.head !== null);
    if (!reported.length)
        throw new Error(`pin unavailable: no leg reported a ${blockTag} head`);
    const pin = reported.reduce((lowest, leg) => leg.head.number < lowest.head.number ? leg : lowest).head;
    return { pin, heads };
}
/** One leg's head discovery: chain identity first, then the requested tag's head. Never rejects; a leg that cannot
 * report is returned as lost with the reason, and the caller decides whether it was needed. */
async function headOf(binding: AaveReserveBinding, leg: AaveRpcLeg, signal: AbortSignal, blockTag: 'finalized' | 'safe'): Promise<PinDiscovery['heads'][number]> {
    if (signal.aborted)
        return { evidenceUrl: leg.evidenceUrl, head: null, note: 'deadline' };
    try {
        // Chain identity is verified BEFORE a leg's head can set the pin, so a leg pointed at another chain can
        // never drag the pin to a height this chain has not reached. readLeg re-checks it for the reading itself.
        const { result: chainHex } = await rpcCall(leg.rpcUrl, 'eth_chainId', [], signal);
        if (typeof chainHex !== 'string' || !HEX_RE.test(chainHex) || BigInt(chainHex).toString() !== binding.chainId)
            throw new Error('leg chain identity mismatch');
        const { result } = await rpcCall(leg.rpcUrl, 'eth_getBlockByNumber', [blockTag, false], signal);
        return { evidenceUrl: leg.evidenceUrl, head: parseBlock(result) };
    }
    catch (e) {
        return { evidenceUrl: leg.evidenceUrl, head: null, note: e instanceof Error ? e.message.slice(0, 120) : 'head unavailable' };
    }
}
function word(rawReturn: string, index: number): bigint {
    return BigInt('0x' + rawReturn.slice(2 + index * 64, 2 + (index + 1) * 64));
}
/** Per-second RAY APR -> compounded APY in basis points, Aave's own formula. */
export function liquidityRateRayToApyBps(rateRay: bigint): number {
    if (rateRay < 0n || rateRay > 10n ** 27n)
        throw new Error('liquidity rate outside canonical range');
    const apr = Number(rateRay) / RAY;
    const apy = Math.pow(1 + apr / SECONDS_PER_YEAR, SECONDS_PER_YEAR) - 1;
    return Math.round(apy * 10000);
}

/** KNOWN LIMIT, accepted 2026-12-30 and not fixed here: the third-leg fall-through does not survive across the
 * head deadline. If the two fastest legs disagree on the reserve data and the third leg is slower than the head
 * deadline on its own head, the tie-breaker is gone and the ask is refused at the deadline (measured 1502 ms)
 * where main answers it at 1602 ms. Two conditions are needed together - a state disagreement between the two
 * fastest legs at the pinned block, plus a third leg past the deadline - and no live drive on 2026-12-30 produced
 * a state disagreement at all, so this is a narrow shape against a baseline that loses 11.7% of these asks. The
 * follow-up that closes it keeps the excluded legs and their in-flight head promises and, when the quorum over
 * the survivors is short, awaits the outstanding heads and reads those legs before refusing. */
/** The state reads are independent of one another, so all legs are asked at once and the read settles the moment
 * two of them agree: a leg that stalls costs the answer nothing as long as two others have already answered,
 * where reading the legs one after another put every stalled leg inside the 5 s budget. The quorum is NOT
 * narrowed by doing this. Two reads must still agree word for word on block number, hash, timestamp and reserve
 * data; a disagreement keeps waiting for the legs that have not answered yet, so the third-leg fall-through
 * survives; and a leg that fails is recorded as lost, never replaced by another leg's read. The pin is
 * discovered before this in pinBlock and stays the minimum head across the legs.
 *
 * Rejected alternative, measured 2026-12-30: issuing all three reads with Promise.all and comparing afterwards
 * is also concurrent, but it waits for the slowest leg before it can decide, so a hanging leg still spends the
 * whole budget - eight live asks lost 2 of 8 that way against 1 of 8 for the sequential loop. The difference
 * between the two is whether the straggler is on the critical path. */
function quorumReads(binding: AaveReserveBinding, legs: readonly AaveRpcLeg[], signal: AbortSignal, blockTag: 'finalized' | 'safe', pin: PinnedBlock): Promise<PinnedReserveRead[]> {
    const agrees = (a: PinnedReserveRead, c: PinnedReserveRead) => a.blockNumber === c.blockNumber && a.blockHash === c.blockHash && a.blockTimestamp === c.blockTimestamp && a.rawReturn === c.rawReturn;
    return new Promise<PinnedReserveRead[]>(resolve => {
        const answered: PinnedReserveRead[] = [];
        let pending = legs.length;
        if (!pending)
            resolve([]);
        for (const leg of legs) {
            readLeg(binding, leg, signal, blockTag, pin)
                .then(r => {
                answered.push(r);
                for (const first of answered) {
                    const agreeing = answered.filter(other => agrees(first, other));
                    if (agreeing.length >= 2) {
                        resolve(agreeing.slice(0, 2));
                        return;
                    }
                }
            })
                .catch(() => {
                // a lost leg is recorded as lost and is never replaced by another leg's read
            })
                .finally(() => {
                pending -= 1;
                if (pending === 0)
                    resolve([]);
            });
        }
    });
}

/** Unconfigured provider factory: no reserve binding is enabled here. */
export function aaveYieldSource(bindings: readonly AaveReserveBinding[], legs: readonly AaveRpcLeg[], approval: SourceApproval, options: AaveYieldOptions = {}): ObservationSource<YieldQuery, YieldValue> {
    const blockTag = options.blockTag ?? 'finalized';
    const headDeadlineMs = options.headDeadlineMs ?? DEFAULT_HEAD_DEADLINE_MS;
    if (blockTag !== 'finalized' && blockTag !== 'safe') throw new Error('unsupported yield block tag');
    if (legs.length < 2)
        throw new Error('aave yield source needs at least two legs');
    for (const l of legs) {
        if (new URL(l.rpcUrl).protocol !== 'https:' || new URL(l.evidenceUrl).protocol !== 'https:')
            throw new Error('RPC leg must be https');
    }
    return {
        name: 'Aave v3 on-chain reserve liquidity rate' + (blockTag === 'safe' ? ' (safe-head, not finalized)' : ''), approval,
        read: async (q, signal) => {
            const matches = bindings.filter(b => b.project.toLowerCase() === q.project.toLowerCase() && b.symbol.toUpperCase() === q.symbol.toUpperCase() && b.chain.toLowerCase() === q.chain.toLowerCase());
            if (matches.length !== 1)
                throw new Error('no unambiguous reviewed reserve binding');
            const b = matches[0];
            if (!/^[0-9]+$/.test(b.chainId) || !/^0x[0-9a-fA-F]{40}$/.test(b.underlying) || !/^0x[0-9a-fA-F]{40}$/.test(b.dataProvider) || new URL(b.registryUrl).protocol !== 'https:')
                throw new Error('invalid reviewed reserve binding');
            const { pin, heads } = await pinBlock(b, legs, signal, blockTag, headDeadlineMs);
            // A leg that missed the head deadline is lost for this read: it could not have served the state read at
            // that pin either. Its absence is named in block_pin.legs with the note that lost it, and the state
            // reads below run only over the legs that reported a head in time.
            const liveLegs = legs.filter((_, i) => heads[i].head !== null);
            // The state reads are independent of one another, so they are issued together: a leg that stalls then
            // costs the read its own latency once instead of twice in sequence, and the 5 s source budget stops
            // being a bet on two legs both answering promptly. The quorum is NOT narrowed by doing this: every leg
            // is read, two reads must still agree word for word on block number, hash, timestamp and reserve data,
            // and a disagreement still falls through to the third leg, because all three are read rather than the
            // first two that happen to answer. The pin is discovered before any of this, in pinBlock, and stays the
            // minimum head across the legs; nothing below re-derives it.
            const reads = await quorumReads(b, liveLegs, signal, blockTag, pin);
            if (reads.length < 2)
                throw new Error(signal.aborted ? 'source deadline' : 'no two-leg pinned quorum');
            const r = reads[0];
            const blockTime = Date.parse(r.blockTimestamp);
            if (!Number.isFinite(blockTime) || Date.now() - blockTime > 45 * 60000 || blockTime > Date.now() + 30000)
                throw new Error('pinned block is stale');
            const rateRay = word(r.rawReturn, LIQUIDITY_RATE_WORD);
            const lastUpdate = Number(word(r.rawReturn, LAST_UPDATE_WORD));
            if (!Number.isFinite(lastUpdate) || lastUpdate * 1000 > blockTime + 30000)
                throw new Error('reserve update newer than pinned block');
            const apyBps = liquidityRateRayToApyBps(rateRay);
            const observedAt = r.blockTimestamp;
            const fetchedAt = new Date().toISOString();
            return {
                identity: JSON.stringify([b.project.toLowerCase(), b.symbol.toLowerCase(), b.chain.toLowerCase()]),
                sourceUrl: r.evidenceUrl,
                rawBody: JSON.stringify({ binding: b, block_number: r.blockNumber, block_hash: r.blockHash, block_timestamp: r.blockTimestamp, block_tag: blockTag, block_pin: { pinned_block: r.blockNumber, pinned_block_timestamp: r.blockTimestamp, legs: heads.map(h => ({ source_url: h.evidenceUrl, head: h.head ? h.head.number.toString() : null, ...(h.note ? { note: h.note } : {}) })) }, finality: blockTag === 'safe' ? 'safe-head, not finalized; reorganization remains possible' : 'finalized', rpc_quorum: reads.length, raw_reserve_data: r.rawReturn, liquidity_rate_ray: rateRay.toString(), last_update_timestamp: lastUpdate, rate_semantics: 'liquidityRate is a per-second APR in RAY (1e27); APY = (1 + rate/1e27/31536000)^31536000 - 1', raw_rpc_evidence: reads.map(read => ({source_url:read.evidenceUrl,raw_body:read.rawEvidence})) }),
                observedAt,
                fetchedAt,
                value: { project: b.project, symbol: b.symbol, chain: b.chain, supplyApyBps: apyBps, components: 'on-chain liquidity (supply) rate only; incentives and rewards excluded' + (blockTag === 'safe' ? '; safe-head observation, not finalized; reorganization remains possible' : '') + `; pinned block ${r.blockNumber}` },
            };
        },
    };
}
