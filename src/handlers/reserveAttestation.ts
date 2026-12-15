import {handleReserveBacking} from './reserveBacking';
import {handleTokenSupply} from './tokenSupply';
import {TOKEN_CONTRACTS,ADDRESS_RE} from './tokenContracts';
// ASSET_RESERVE_ATTESTATION_GENERAL: exact symbols in POR_FEEDS, plus verified issuance aliases.
//
// Zero-LLM. The latest Chainlink Proof-of-Reserve attestation for a
// supported asset, read on ethereum mainnet through the 2-of-N RPC
// quorum (txLookup doctrine), with a SHA-256 receipt over the exact
// upstream bodies. Probed live 2026-11-23: all three feeds answered
// (WBTC 116,144.74510048 at 1795338491; cbBTC 102,645.96213963 at
// 1795361399; TUSD 501,928,900.88 at 1795321451).
//
// Intent contract (read 2026-11-23): request asset (string); scored
// attested_reserve (number, [1, 1e18], micro-units of the underlying);
// off-chain asset, block, source.
//
// FEEDS: official Chainlink reference data directory
// (reference-data-directory.vercel.app/feeds-mainnet.json, retrieved
// 2026-11-23, hashed into the fixture set). Only feeds probed live
// AND inside the contract's micro-unit range are served. (An earlier
// note here said stETH PoR exceeds the range. It does not: 18 decimals,
// answer ~9.70e24 raw x 10^(6-18) = ~9.70e12 micro-ETH, inside [1, 1e18].
// Checked 2026-11-26.) Unlisted assets get a disclosed coverage-only null answer.
// Micro-unit conversion:
// answer x 10^(6 - feedDecimals); a non-zero remainder is floored and
// the remainder disclosed in the receipt.
//
// QUORUM: decimals() and latestRoundData() are eth_call'd at "latest"
// on every ethereum RPC leg; at least 2 legs must return the identical
// response body (2-of-N: a single dissenting leg is outvoted), else 502.
// Feeds flagged refuseStale are refused with 502 STALE_ATTESTATION when
// older than their heartbeat; the earlier feeds still serve it flagged. The attestation's own
// updatedAt is always named with its age; the feed's heartbeat is
// feed-specific (86400s default). Without refuseStale, stale data is served
// with staleness stated, never silently refreshed.
import {withAnswerClass} from "../core/answerClass";
import { ApiError, badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt, sha256Hex, unstoredReceipt } from "../core/receipt";
import { elapsedMs, budgetExpired, startBudget, type RequestBudget } from "../core/requestBudget";
import { saveReceipt } from "../core/storage";
import { recordFeedReadRefusal, recordFeedReadShare } from "../core/requestMetrics";
import { CHAIN_RPCS } from "../config/chains";

// The request ceiling lives on the shared budget wrapper (src/core/requestBudget.ts), keyed by this intent.
const UA = "VeriReceipt/2.0 reserve-attestation observer (+https://verireceipt.vercel.app)";
const DEFAULT_HEARTBEAT_S = 86400;

export const INTENT = "ASSET_RESERVE_ATTESTATION_GENERAL";

export interface PorFeed { asset: string; proxy: string; feedName: string; issuer?: string; heartbeat?: number; reserveUnit?: string; refuseStale?: boolean; note?: string }
/** The 18 served Proof of Reserve feeds. WBTC, cbBTC and TUSD were probed live 2026-11-23, eight more 2026-11-25
 *  and seven more 2026-11-26 (stETH, eETH, BGBTC, HBTC, swETH, rswETH, C1USD), each from the reference data directory
 *  at reference-data-directory.vercel.app (a vercel.app host, not a Chainlink domain) plus 3-leg Ethereum RPC reads.
 *  issuer is named only where an issuer or feed page supports it (sources in the comment above the 2026-11-26 entries).
 *  heartbeat: seconds before the attestation is stale (default 86400). refuseStale: refuse with 502 STALE_ATTESTATION
 *  instead of serving it flagged (set on the 2026-11-26 entries only). note: extra answer sentence (BGBTC only). */
export const POR_FEEDS: Record<string, PorFeed> = {
  // Issuer names (2026-11-26) are the issuer of the asset, sourced from issuer pages: Lido help.lido.fi/en/articles/5230610-what-is-steth;
  // ether.fi etherfi.gitbook.io/etherfi/products/staking/eeth; Bitget bitget.com/blog/articles/bitget-chainlink-proof-of-reserve-bgbtc-2025;
  // Huobi htx.com/news/87636; Swell swellnetwork.io/post/rswethpor and chain.link/blog/chainlink-for-lsts-and-lrts; Kinesis support.kinesis.money (C1USD).
  // Additional feeds: directory and 3-of-3 RPC reads verified 2026-11-26. refuseStale: older than the heartbeat is refused, never served.
  STETH: {"asset": "stETH", "proxy": "0xAd410E655C0fE4741F573152592eeb766e686CE7", "feedName": "stETH Proof of Reserves", "issuer": "Lido", "heartbeat": 21600, "reserveUnit": "ETH", "refuseStale": true},
  EETH: {"asset": "eETH", "proxy": "0xC8cd82067eA907EA4af81b625d2bB653E21b5156", "feedName": "eETH Proof of Reserves", "issuer": "ether.fi", "heartbeat": 86400, "reserveUnit": "ETH", "refuseStale": true},
  BGBTC: {"asset": "BGBTC", "proxy": "0xADcc914F882965Ef1B2f1043522b3B81ED081491", "feedName": "BGBTC Proof of Reserves", "issuer": "Bitget", "heartbeat": 86400, "reserveUnit": "BTC", "refuseStale": true, "note": "The reserve is for the Bitget BGBTC asset across chains; this feed is read on Ethereum mainnet."},
  HBTC: {"asset": "HBTC", "proxy": "0x0A8cD0115B1EE87EbA5b8E06A9a15ED93e230f7a", "feedName": "HBTC Proof of Reserves", "issuer": "Huobi", "heartbeat": 259200, "reserveUnit": "BTC", "refuseStale": true},
  SWETH: {"asset": "swETH", "proxy": "0x60cbE8D88EF519cF3C62414D76f50818D211fea1", "feedName": "Swell ETH Proof of Reserves", "issuer": "Swell Network", "heartbeat": 86400, "reserveUnit": "ETH", "refuseStale": true},
  RSWETH: {"asset": "rswETH", "proxy": "0x0c89c488e763AC2d69cB058CCAC7A8B283EE3DbA", "feedName": "Swell Restaked ETH Proof of Reserves", "issuer": "Swell Network", "heartbeat": 86400, "reserveUnit": "ETH", "refuseStale": true},
  C1USD: {"asset": "C1USD", "proxy": "0xAFa801e508613be7CA88D2d0fDB3F84f4c1B0384", "feedName": "C1USD Reserves", "issuer": "Kinesis Money", "heartbeat": 86400, "reserveUnit": "USD", "refuseStale": true},
  // Additional feeds: directory and 3-of-3 RPC reads verified 2026-11-25.
  FBTC: {"asset": "FBTC", "proxy": "0x75A0d3264a949C2C920d7F25Df174af1FaF73399", "feedName": "FBTC Proof of Reserves", "issuer": "Ignition", "heartbeat": 86400, "reserveUnit": "BTC"},
  LBTC: {"asset": "LBTC", "proxy": "0x70c158c7731Da2C14BC84aEBa39A4FF703DDc7d2", "feedName": "Lombard Proof of Reserves", "issuer": "Lombard", "heartbeat": 86400, "reserveUnit": "BTC"},
  USDW: {"asset": "USDW", "proxy": "0xe2c4E28D938aA42A5c5EDD5193f7BD2a972Bf7Bf", "feedName": "USDW Reserves", "issuer": "Wenia", "heartbeat": 43200, "reserveUnit": "USD"},
  UNIBTC: {"asset": "uniBTC", "proxy": "0xc590D9fb8eE78a0909dFF341ccf717000b7b7fF2", "feedName": "uniBTC Proof of Reserves", "issuer": "Bedrock", "heartbeat": 86400, "reserveUnit": "BTC"},
  SOLVBTC: {"asset": "SolvBTC", "proxy": "0xda9258AFc797Cd64d1b6FC651051224cdAB1B25E", "feedName": "SolvBTC Proof of Reserves", "issuer": "Solv Protocol", "heartbeat": 86400, "reserveUnit": "BTC"},
  XSOLVBTC: {"asset": "xSolvBTC", "proxy": "0x461790bDAF5aeD3df6a88cB97Dec42DD0EFA73c0", "feedName": "xSolvBTC Proof of Reserves", "issuer": "Solv Protocol", "heartbeat": 86400, "reserveUnit": "BTC"},
  KAU: {"asset": "KAU", "proxy": "0xaB5Dd7DD7669072a1Ef27c0ba241120A27A1aeC3", "feedName": "KAU Reserves", "issuer": "Kinesis Money", "heartbeat": 86400, "reserveUnit": "g"},
  KAG: {"asset": "KAG", "proxy": "0x3F0543aA057BcAeA152Fe9462Cb3ffaB305a6F8D", "feedName": "KAG Reserves", "issuer": "Kinesis Money", "heartbeat": 86400, "reserveUnit": "ozt"},
  WBTC: { asset: "WBTC", proxy: "0xa81FE04086865e63E12dD3776978E49DEEa2ea4e", feedName: "WBTC Proof of Reserves", issuer: "BitGo" },
  CBBTC: { asset: "cbBTC", proxy: "0xcBe87Dc0Cf9d807848a3E703B01A90B28eCFb2a7", feedName: "cbBTC Reserves", issuer: "Coinbase" },
  // The TUSD feed docs name TrueUSD/TrueUSDB tokens and attestor Moore Hong Kong,
  // not an issuer entity, so no issuer name is served for TUSD.
  TUSD: { asset: "TUSD", proxy: "0xBE456fd14720C3aCCc30A2013Bffd782c9Cb75D5", feedName: "TUSD Reserves" },
};

// Official issuer contract lists, verified 2026-11-23. These contracts
// measure Ethereum issuance only, not all native chains backed by the feed.
const ETHEREUM_TOKENS: Record<string, { address: string; decimals: number }> = {
  WBTC: { address: "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", decimals: 8 },
  CBBTC: { address: "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", decimals: 8 },
  TUSD: { address: "0x0000000000085d4780b73119b644ae5ecd22b376", decimals: 18 },
};

const DECIMALS_SEL = "0x313ce567";
const LATEST_ROUND_SEL = "0xfeaf968c";

/** A LEASE, not a membership flag (2026-12-15). The old set was registered under [url, to] for a required read and
 *  released only in the io's own finally, so an io that never settled - a socket that ignores its abort - held the key
 *  for the life of the process and every later read of that feed on that leg was refused before any request was made.
 *  One hung call took a feed out until the next deploy. Three properties replace it: the key names the SELECTOR, so one
 *  hung call cannot refuse a different one; the lease carries its own expiry, so a holder cannot outlive the deadline it
 *  was given; and an expired lease is reclaimable by the next reader, so the next reader is never blocked by a dead one. */
interface ReadLease { startedAt: number; expiresAt: number; io: Promise<{ body: string; result: string }> }
const feedLeases = new Map<string, ReadLease>();
const supplyLeases = new Map<string, ReadLease>();
export function resetReserveFeedReadsForTests() { feedLeases.clear(); }
/** Test-only view of the required-read leases: the keys that are held and their expiry. A behavioural test cannot see
 *  the difference between a lease released at its deadline and one released when a dead socket finally closes, and the
 *  three mutations that separate them all survived the behavioural set - so the state itself is what gets asserted. */
export function __feedLeaseStateForTests(): { key: string; expiresAt: number }[] {
  return [...feedLeases].map(([key, lease]) => ({ key, expiresAt: lease.expiresAt }));
}
/** The same view of the optional supply pool, whose keys carry the block as well as the selector. */
export function __supplyLeaseStateForTests(): { key: string; expiresAt: number }[] {
  return [...supplyLeases].map(([key, lease]) => ({ key, expiresAt: lease.expiresAt }));
}
export function resetReserveSupplyReadsForTests() { supplyLeases.clear(); }
/** The asset a contract address belongs to, for the refusal label. Falls back to the address itself, never to a guess. */
function feedLabelFor(to: string): string {
  const lower = to.toLowerCase();
  for (const feed of Object.values(POR_FEEDS)) if (feed.proxy.toLowerCase() === lower) return feed.asset;
  return lower;
}
function legLabel(url: string): string { try { return new URL(url).host; } catch { return "unknown"; } }
async function boundedRpcCall(url: string, data: string, to: string, deadline: number, required: boolean, block = "latest"): Promise<{body: string; result: string}> {
  const leases = required ? feedLeases : supplyLeases;
  // The SELECTOR and the BLOCK are both in the key. The selector, because one hung decimals() read must not refuse
  // latestRoundData() on the same leg. The block, because the same token is read at a pinned finalized block on one path
  // and at "latest" on another: sharing a lease across two blocks would serve one request the other block's body while
  // its receipt records its own block, which is a silently wrong answer rather than a refusal.
  const key = JSON.stringify(required ? [url, to, data, block] : [url, data, to, block]);
  const now = Date.now();
  if (now >= deadline) {
    // Refused before any request is made, because the budget was already spent by an earlier read in the same request.
    // This is the path the HBTC answer took (stage latestRoundData(), 0 of 3 legs, 9,002 ms), so it is counted. The age
    // is -1: there is no holder to age, and a zero would read as one that started this instant.
    if (required) recordFeedReadRefusal(feedLabelFor(to), legLabel(url), data, -1);
    throw Error("reserve source unavailable");
  }
  const held = leases.get(key);
  if (held && held.expiresAt > now) {
    // DEDUPE, PRESERVED: a second identical read while a live holder is in flight shares that one upstream call instead
    // of issuing another. The joiner keeps its own deadline through the race, so it cannot outlive its budget waiting
    // on someone else's read, and the timer is cleared on both paths rather than left to hold the loop open.
    if (required) recordFeedReadShare(feedLabelFor(to), legLabel(url), data, now - held.startedAt);
    let joinTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([held.io, new Promise<never>((_, reject) => {
        joinTimer = setTimeout(() => reject(Error("reserve RPC deadline")), Math.max(0, deadline - Date.now()));
      })]);
    } finally { clearTimeout(joinTimer); }
  }
  if (held) leases.delete(key); // expired: reclaimable, so a dead holder cannot block the next reader
  if (!required && leases.size >= 16) {
    // The SUPPLY pool's cap, which is the only pool with a cap. Refused before any request is made, and counted for the
    // same reason every other pre-request refusal is: from outside it is indistinguishable from an upstream failure. The
    // label says which pool, because the snapshot's total combines both and a bare asset name would read as a feed.
    recordFeedReadRefusal(`${feedLabelFor(to)} (supply pool)`, legLabel(url), data, -1);
    throw Error("reserve source unavailable");
  }
  const abort = new AbortController();
  let leaseRef: ReadLease | null = null;
  // An io that throws SYNCHRONOUSLY - a non-async throw, as native fetch does on an invalid URL - runs its finally while
  // leaseRef is still null, so nothing deletes the key and the refusal window this branch removes comes back in
  // miniature: the race settles on the already-rejected io and only the expiry frees the key. This flag closes that.
  let settledBeforeLease = false;
  const io = (async () => {
    try {
      const res = await fetch(url, { method: "POST", redirect: "error", signal: abort.signal,
        headers: { "content-type": "application/json", "User-Agent": UA },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{to, data}, block] }) });
      if (!res.ok || !res.body) throw Error("reserve RPC HTTP unavailable");
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > 10000) { void reader.cancel().catch(() => {}); throw Error("reserve RPC body too large"); }
        chunks.push(part.value);
      }
      const body = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(body);
      if (parsed.error || typeof parsed.result !== "string" || !/^0x[0-9a-fA-F]*$/.test(parsed.result)) throw Error("reserve RPC invalid envelope");
      return {body, result: parsed.result.toLowerCase()};
    } finally {
      // Only if the lease is still ours: a reader that reclaimed this key after our expiry must keep its own lease, so a
      // late arrival from a dead read cannot delete the new holder's key.
      if (leaseRef !== null && leases.get(key) === leaseRef) leases.delete(key);
      else if (leaseRef === null) settledBeforeLease = true;
    }
  })();
  const lease: ReadLease = { startedAt: now, expiresAt: deadline, io };
  leaseRef = lease;
  leases.set(key, lease);
  if (settledBeforeLease) leases.delete(key); // the io died before it had a lease to release
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([io, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        // Deadline-driven release: the lease ends here whether or not the io ever settles, which is the whole fix.
        if (leases.get(key) === leaseRef) leases.delete(key);
        reject(Error("reserve RPC deadline"));
      }, Math.max(0, deadline - Date.now()));
    })]);
  } finally { clearTimeout(timer); }
}

/** A quorum that could not be read, with the legs that answered and the legs that did not. It is thrown where the
 * measurement fails and caught where the handler decides how to answer: the same condition reached from two reads is
 * still one condition, and the answer has to name the legs rather than say "unavailable". */
export class QuorumShortfall extends Error {
  constructor(readonly code: string, message: string, readonly detail: { what: string; legs_answered: string[]; legs_failed: string[]; legs_total: number; distinct_results?: number }) {
    super(message);
    this.name = "QuorumShortfall";
  }
}

async function quorumCall(rpcs: string[], data: string, to: string, what: string, deadline: number, required = false, block = "latest"): Promise<{ result: string; bodies: Record<string, string> }> {
  const settled = await Promise.allSettled(rpcs.map((url) => boundedRpcCall(url, data, to, deadline, required, block)));
  const ok: { body: string; result: string }[] = [], legsAnswered: string[] = [], legsFailed: string[] = [];
  settled.forEach((s, i) => { if (s.status === "fulfilled") { ok.push(s.value); legsAnswered.push(rpcs[i]); } else legsFailed.push(rpcs[i]); });
  if (ok.length < 2) {
    throw new QuorumShortfall("RPC_QUORUM_UNREACHABLE", `fewer than two ethereum RPC legs answered ${what} (${ok.length}/${rpcs.length})`,
      { what, legs_answered: legsAnswered, legs_failed: legsFailed, legs_total: rpcs.length });
  }
  const groups = new Map<string, { result: string; bodies: Record<string, string>; n: number }>();
  ok.forEach((r, i) => {
    const g = groups.get(r.result) ?? { result: r.result, bodies: {}, n: 0 };
    g.bodies[`leg${i}`] = r.body;
    g.n += 1;
    groups.set(r.result, g);
  });
  const best = [...groups.values()].sort((a, b) => b.n - a.n)[0];
  if (best.n < 2) {
    throw new QuorumShortfall("RPC_QUORUM_DISAGREEMENT", `the ethereum RPC legs disagree on ${what}; no attestation is guessed`,
      { what, legs_answered: legsAnswered, legs_failed: legsFailed, legs_total: rpcs.length, distinct_results: groups.size });
  }
  if (best.result === "0x") {
    throw upstreamUnavailable("FEED_UNREADABLE", `the PoR feed answered empty for ${what} on ${best.n} agreeing legs; refusing to serve`);
  }
  return { result: best.result, bodies: best.bodies };
}

/** The finalized block number every leg agrees on, so a supply figure can be pinned to it.
 * Two legs must agree; one leg is never enough and disagreement serves nothing. */
async function finalizedBlockRead(rpcs: string[], deadline: number): Promise<{ number: number; hex: string; bodies: Record<string, string> }> {
  const read = async (url: string) => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), Math.max(0, deadline - Date.now()));
    try {
      const res = await fetch(url, { method: "POST", redirect: "error", signal: abort.signal,
        headers: { "content-type": "application/json", "User-Agent": UA },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["finalized", false] }) });
      if (!res.ok) throw Error("block read unavailable");
      const body = await res.text();
      if (body.length > 200000) throw Error("block body too large");
      const parsed = JSON.parse(body) as { result?: { number?: string } };
      const n = parsed.result?.number;
      if (typeof n !== "string" || !/^0x[0-9a-fA-F]+$/.test(n)) throw Error("block read invalid");
      return { number: Number(BigInt(n)), body };
    } finally { clearTimeout(timer); }
  };
  const settled = await Promise.allSettled(rpcs.map(read));
  const ok: { number: number; body: string }[] = [], legsAnswered: string[] = [], legsFailed: string[] = [];
  settled.forEach((s, i) => { if (s.status === "fulfilled") { ok.push(s.value); legsAnswered.push(rpcs[i]); } else legsFailed.push(rpcs[i]); });
  if (ok.length < 2) throw new QuorumShortfall("RPC_QUORUM_UNREACHABLE", `fewer than two ethereum RPC legs answered the finalized block (${ok.length}/${rpcs.length})`,
    { what: "eth_getBlockByNumber(finalized)", legs_answered: legsAnswered, legs_failed: legsFailed, legs_total: rpcs.length });
  const groups = new Map<number, { n: number; bodies: Record<string, string> }>();
  ok.forEach((r, i) => { const g = groups.get(r.number) ?? { n: 0, bodies: {} }; g.n += 1; g.bodies[`leg${i}`] = r.body; groups.set(r.number, g); });
  const best = [...groups.entries()].sort((a, b) => b[1].n - a[1].n)[0];
  if (!best || best[1].n < 2) throw new QuorumShortfall("RPC_QUORUM_DISAGREEMENT", "the ethereum RPC legs disagree on the finalized block number; no supply is served",
    { what: "eth_getBlockByNumber(finalized)", legs_answered: legsAnswered, legs_failed: legsFailed, legs_total: rpcs.length, distinct_results: groups.size });
  return { number: best[0], hex: "0x" + best[0].toString(16), bodies: best[1].bodies };
}

/** Exact decimal text for a base-unit integer: BigInt division and remainder, no float. */
export function decimalString(raw: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const int = raw / base;
  if (decimals === 0) return int.toString();
  const frac = (raw % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int.toString();
}

export interface RoundData { roundId: bigint; answer: bigint; updatedAt: number }

export function parseRoundData(hex: string): RoundData {
  const h = hex.slice(2);
  if (h.length < 64 * 5) throw upstreamUnavailable("FEED_BAD_BODY", "the latestRoundData answer is short; refusing to parse it");
  return {
    roundId: BigInt(`0x${h.slice(0, 64)}`),
    answer: BigInt(`0x${h.slice(64, 128)}`),
    updatedAt: Number(BigInt(`0x${h.slice(192, 256)}`)),
  };
}

/** Exact decimal rendering of a raw feed answer (BigInt, no float rounding), thousands-grouped, trailing zeros trimmed. Display only. */
export function exactReserveText(raw: bigint, decimals: number): string {
  const div = 10n ** BigInt(decimals);
  const whole = (raw / div).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = (raw % div).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}

const RESERVE_ALIASES:Record<string,string>={
 'wrapped bitcoin':'WBTC','wrapped btc':'WBTC','coinbase wrapped bitcoin':'CBBTC','coinbase wrapped btc':'CBBTC','coinbase bitcoin':'CBBTC','trueusd':'TUSD','true usd':'TUSD',
 'ignition fbtc':'FBTC','lombard bitcoin':'LBTC','lombard btc':'LBTC','solv btc':'SOLVBTC','kinesis gold':'KAU','kinesis silver':'KAG'
};
export function resolveReserveAsset(input:string):string {
 const exact=input.trim().toLowerCase().replace(/\s+/g,' ');
 return RESERVE_ALIASES[exact]??input.trim().toUpperCase();
}
export function reserveInputDiagnostic(input:string):Record<string,unknown> {
 const words=new Set(input.toLowerCase().split(/[^a-z0-9]+/));
 const terms=['wbtc','cbbtc','tusd','usdc','usdt','dai','steth','fbtc','lbtc','bitcoin','wrapped','coinbase','trueusd','gold','silver','btc','eth','reserve','reserves'];
 return {asset_terms:terms.filter(t=>words.has(t)),asset_sha256:sha256Hex(input),asset_length:input.length};
}
/**
 * The feed could not be read by quorum inside the request ceiling. That is a limitation of this measurement, not a
 * refusal and not a finding: a 502 here scores nothing at all and counts toward taking the intent out, while a 200
 * that says plainly which legs answered and which did not is an honest answer to a question we could not answer.
 * Every field that would assert a reserve stays null, because null is "not read" and zero would be a claim.
 */
async function reserveLimitationAnswer(feed: PorFeed, shortfall: QuorumShortfall, budget: RequestBudget, fetchedAt: string): Promise<Record<string, unknown>> {
  const elapsed = elapsedMs(budget);
  const cut = budgetExpired(budget);
  const code = cut ? "REQUEST_BUDGET_EXCEEDED" : shortfall.code;
  const answered = shortfall.detail.legs_answered.length;
  const total = shortfall.detail.legs_total;
  const reason = cut
    ? `the ${budget.ms} ms request budget expired before a quorum returned ${shortfall.detail.what} (${answered} of ${total} legs answered, ${elapsed} ms elapsed)`
    : code === "RPC_QUORUM_UNREACHABLE"
      ? `fewer than two of ${total} ethereum RPC legs returned ${shortfall.detail.what} inside the ${budget.ms} ms ceiling (${answered} answered)`
      : `the ${answered} ethereum RPC legs that answered ${shortfall.detail.what} did not agree, so no reserve is guessed`;
  console.log(JSON.stringify({ event: "asset_reserve_limitation", budget_ms: budget.ms, elapsed_ms: elapsed, reason_code: code, stage: shortfall.detail.what, legs_answered: answered, legs_total: total, cut }));
  const answer = `The ${feed.asset} attested reserve was not read: ${reason}. ` +
    `attested_reserve is null, not zero: this is a limitation of the measurement, not an attestation that the reserve is empty. ` +
    `Legs that answered: ${answered} of ${total}${answered ? ` (${shortfall.detail.legs_answered.join(", ")})` : ""}. ` +
    `Legs that did not: ${shortfall.detail.legs_failed.length ? shortfall.detail.legs_failed.join(", ") : "none"}. ` +
    `No collateral ratio is asserted and no value is guessed.`;
  const evidence = JSON.stringify({ asset: feed.asset, feed: feed.feedName, issuer: feed.issuer ?? null, proxy: feed.proxy,
    reason_code: code, reason, stage: shortfall.detail.what,
    legs_answered: shortfall.detail.legs_answered, legs_failed: shortfall.detail.legs_failed, legs_total: total,
    distinct_results: shortfall.detail.distinct_results ?? null,
    budget_ms: budget.ms, elapsed_ms: elapsed, attested_reserve: null, fetched_at: fetchedAt,
    scope: "the Chainlink PoR feed could not be read by 2-of-N quorum inside the ceiling; nothing is asserted about this reserve" });
  const receipt = makeReceipt(INTENT, "local:asset-reserve-limitation", evidence, `No attestation was produced: ${reason}`);
  receipt.fetched_at = fetchedAt;
  let receiptStatus = "stored";
  try { await saveReceipt(receipt, evidence); } catch { receiptStatus = "persist_failed"; }
  // A receipt that was never written carries no id and no audit link: an id that resolves to nothing asserts a stored
  // artifact that does not exist.
  const servedReceipt = receiptStatus === "stored" ? receipt : unstoredReceipt(receipt);
  return withAnswerClass(envelope(INTENT, {
    attested_reserve: null, asset: feed.asset, reserve_units: null, reserve_unit: feed.reserveUnit ?? feed.asset,
    ethereum_total_supply: null, reserve_vs_ethereum_supply_pct: null, collateral_ratio_pct: null,
    round_id: null, updated_at: null, block: null, source_feed: null,
    measured: false, reason_code: code, reason, receipt_status: receiptStatus,
    legs_answered: shortfall.detail.legs_answered, legs_failed: shortfall.detail.legs_failed, legs_total: total,
  }, servedReceipt as unknown as ReturnType<typeof makeReceipt>, { answer, verdict: "unverified", confidence: 0,
    source: `ethereum RPC quorum could not read the Chainlink ${feed.feedName} feed ${feed.proxy}; fetched ${fetchedAt}` }), INTENT,
    { asset_known: true, source_kind: "por_feed", numeric_vs_null: "null", reserve_asset_bucket: ["WBTC", "cbBTC", "TUSD"].includes(feed.asset) ? feed.asset : "other" });
}

export async function handleReserveAttestation(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const assetRaw = query.asset?.trim();
  if(assetRaw&&assetRaw.length>256)throw badRequest('BAD_ASSET','asset too long');
  if (!assetRaw) throw badRequest("MISSING_PARAM", `asset is required, one of: ${Object.values(POR_FEEDS).map((f) => f.asset).join(", ")}`);
  // Exact Ethereum issuance-address aliases only; never prefixes or cross-chain guesses.
  const addressKey = Object.entries(ETHEREUM_TOKENS).find(([,token]) => token.address === assetRaw.toLowerCase())?.[0];
  const key = addressKey ?? resolveReserveAsset(assetRaw);
  if(key==='WETH'||key==='WSTETH')return handleReserveBacking(key);
  const feed = Object.hasOwn(POR_FEEDS, key) ? POR_FEEDS[key] : undefined;
  if (!feed) {
    console.info(JSON.stringify({event:"reserve_asset_unmapped",...reserveInputDiagnostic(assetRaw)}));
    const publicSymbol=Object.hasOwn(TOKEN_CONTRACTS.ethereum,key)&&/^[A-Z0-9.-]{2,12}$/.test(key)?key:undefined;
    const contract=ADDRESS_RE.test(assetRaw)?assetRaw:TOKEN_CONTRACTS.ethereum[key];
    // No proof-of-reserve feed covers this asset. The field declares a reserve at a pinned
    // block, so the readable, citable number is the token's on-chain total supply at a
    // finalized block agreed by two legs. It is served as that and nothing more: the answer
    // says it is on-chain supply at a block, not an auditor-attested reserve.
    // A verified Ethereum binding: the reserve module's own table first, then the token
    // registry the supply intent already trusts. Decimals are read on chain and, where the
    // binding pins them, checked against the pin.
    const pinned=ETHEREUM_TOKENS[key];
    const registryAddress=Object.hasOwn(TOKEN_CONTRACTS.ethereum,key)?TOKEN_CONTRACTS.ethereum[key]:undefined;
    const token=pinned?{address:pinned.address,decimals:pinned.decimals as number|null}
      :registryAddress?{address:registryAddress,decimals:null as number|null}:undefined;
    let onchain:{block:number;micro:number;microText:string;whole:number;wholeText:string;decimals:number;contract:string;bodies:unknown}|null=null;
    let onchainFailure:string|null=null;
    let onchainFailureText:string|null=null;
    if(token){
      try{
        const rpcs=CHAIN_RPCS.ethereum;
        // The block read has its own budget: one slow leg costs the block, not the figure,
        // and the two value reads still get a full window on the healthy legs.
        const blk=await finalizedBlockRead(rpcs,Date.now()+1200);
        const deadline=Date.now()+2200;
        const [supply,dec]=await Promise.all([
          quorumCall(rpcs,"0x18160ddd",token.address,`totalSupply() at finalized block ${blk.number}`,deadline,false,blk.hex),
          quorumCall(rpcs,DECIMALS_SEL,token.address,"decimals()",deadline,false,blk.hex),
        ]);
        // A supply figure is served only when both reads are provably 32-byte words taken at
        // the block the quorum agreed on. A longer body (a Chainlink round, say) is not a
        // uint and is never decoded as one.
        if(!/^0x[0-9a-f]{64}$/.test(supply.result)||!/^0x[0-9a-f]{64}$/.test(dec.result))throw upstreamUnavailable("FEED_BAD_BODY","the token read at the pinned block was not a 32-byte word; no supply is served");
        if(!Number.isInteger(blk.number)||blk.number<=0||!/^0x[0-9a-f]+$/.test(blk.hex))throw upstreamUnavailable("FEED_BAD_BODY","the finalized block number was not usable; no supply is served");
        // The pinned-decimals check below is a guard for a future registry entry, not a check
        // in force today: every token that carries a pinned binding now also has a proof-of-reserve
        // feed, so it is served by the feed branch and never reaches this line.
        const decN=Number(BigInt(dec.result));
        if(!Number.isInteger(decN)||decN<0||decN>36||(token.decimals!==null&&decN!==token.decimals))throw upstreamUnavailable("FEED_BAD_BODY","the token's decimals did not match the pinned binding; no supply is served");
        const raw=BigInt(supply.result);
        if(raw<=0n)throw unprocessable("NO_USABLE_ATTESTATION","the token's on-chain total supply at the pinned block is zero; refusing to serve it");
        // Micro-units of the underlying asset at any decimals: divide above six, multiply
        // below it. Assuming six under-scales a two-decimal token by six orders of magnitude.
        const micro=decN>=6?raw/(10n**BigInt(decN-6)):raw*(10n**BigInt(6-decN));
        if(micro<1n||micro>10n**18n)throw unprocessable("OUT_OF_CONTRACT_RANGE",`the on-chain total supply is ${micro} micro-units, above the declared field range of 1e18 micro-units: a supply this large cannot be represented in micro-units inside that range, so no figure is served`);
        // Exact whole tokens from BigInt division and remainder; float arithmetic reads
        // 68426454149.800896 where the exact value is 68426454149.8009.
        const wholeText=decimalString(raw,decN);
        const microText=micro.toString();
        onchain={block:blk.number,micro:Number(micro),microText,whole:Number(wholeText),wholeText,decimals:decN,contract:token.address,bodies:{block:blk.bodies,supply:supply.bodies,decimals:dec.bodies}};
      }catch(e){onchainFailure=e instanceof ApiError||e instanceof QuorumShortfall?e.code:"RPC_UNAVAILABLE";onchainFailureText=e instanceof ApiError||e instanceof QuorumShortfall?e.message:null;onchain=null;}
    }
    let issuance:Record<string,unknown>|null=null;
    if(!onchain&&contract){try{const supplied=await handleTokenSupply({token:contract,chain:'ethereum'});issuance={total_supply:supplied.total_supply,supply_base_units:supplied.supply_base_units,decimals:supplied.decimals,symbol:supplied.token_symbol,contract,chain:'ethereum',scope:'Ethereum ERC20 issuance only, not reserves, backing or solvency',source_receipt:supplied.receipt};}catch{issuance=null;}}
    const fetchedAt=new Date().toISOString();
    const covered=Object.values(POR_FEEDS).map(f=>f.asset);
    const notFoundReason=`The proof-of-reserve feeds read here (Chainlink, Ethereum) carry no feed for this asset; the feeds held are ${covered.join(', ')}.`;
    const fields={asset:publicSymbol??null,attested_reserve:onchain?onchain.micro:null,block:onchain?`block ${onchain.block} (finalized)`:null,reserve:null,round_id:null,updated_at:null,attested_reserve_exact:onchain?onchain.microText:null,total_supply:onchain?onchain.whole:issuance?.total_supply??null,total_supply_exact:onchain?onchain.wholeText:null,ethereum_total_supply:onchain?onchain.whole:issuance?.total_supply??null,reserve_vs_ethereum_supply_pct:null,collateral_ratio_pct:null,issuance:onchain?{...onchain}:issuance,found:!!onchain,status:onchain?'onchain_supply':!onchainFailure?'coverage_unavailable':onchainFailure.startsWith('RPC_')?'rpc_unavailable':onchainFailure==='OUT_OF_CONTRACT_RANGE'||onchainFailure==='NO_USABLE_ATTESTATION'?'supply_out_of_range':onchainFailure==='FEED_BAD_BODY'?'feed_bad_body':'coverage_unavailable',reason:onchain?notFoundReason:`${notFoundReason}${onchainFailure?` On-chain total supply was not served (${onchainFailure}): ${onchainFailureText??''}.`:''}`,reason_code:onchain?'onchain_supply_not_an_attestation':'no_verified_reserve_source'};
    const evidence=JSON.stringify({requested_asset_sha256:sha256Hex(assetRaw),...(publicSymbol?{public_symbol:publicSymbol}:{}),...fields,method:onchain?'On-chain ERC20 totalSupply at a finalized block agreed by 2-of-N RPC quorum; the field reports that supply, not an auditor-attested reserve':'No verified reserve source; available Ethereum issuance is separately receipted and is not collateral evidence',fetched_at:fetchedAt});
    const receipt=makeReceipt(INTENT,onchain?`ethereum RPC quorum, ERC20 totalSupply at block ${onchain.block}`:'urn:verireceipt:reserve-coverage',evidence,onchain?'on-chain total supply at a pinned finalized block; not an auditor-attested reserve':'coverage decision; no reserve attestation or collateral ratio asserted');
    receipt.fetched_at=fetchedAt;
    try{await saveReceipt(receipt,evidence);}catch{throw upstreamUnavailable('RECEIPT_PERSIST_FAILED','coverage evidence could not be stored');}
    const answer=onchain
      ? `${publicSymbol??'This asset'}: on-chain total supply ${onchain.wholeText} tokens (${onchain.microText} micro-units${onchain.decimals>6?', floored from the base-unit read':''}) at finalized block ${onchain.block}, read by 2-of-N ethereum RPC quorum; no proof-of-reserve attestation is held for this asset, and no Chainlink proof-of-reserve feed on Ethereum covers it, so no attested reserve is served. This is the token's on-chain supply at that block; it is not an auditor-attested reserve, and no collateral ratio is asserted.${onchain.micro>9007199254740991n?' The numeric attested_reserve field is rounded to the nearest representable double; the exact figure is attested_reserve_exact.':''} ${notFoundReason}`
      : `No proof-of-reserve attestation is held for this asset. ${notFoundReason} No reserve or collateral ratio is asserted, and no value is guessed. ${onchainFailure?`On-chain total supply was not served (${onchainFailure}): ${onchainFailureText??''}. `:''}${issuance?'Ethereum ERC20 issuance was separately read by quorum: '+issuance.total_supply+' tokens. This is issuance only, not reserve backing or a solvency audit.':'Ethereum issuance is unavailable or no exact Ethereum token binding resolves.'}`;
    return withAnswerClass(envelope(INTENT,fields,receipt,{answer,verdict:onchain?'verified':onchainFailure?'unverified':'not_found',confidence:onchain?0.8:0.8,source:onchain?`Ethereum ERC20 totalSupply at finalized block ${onchain.block} via 2-of-N RPC quorum; not an auditor attestation`:'local coverage decision'+(issuance?'; separately receipted Ethereum token issuance quorum':'')}),INTENT,{asset_known:!!onchain,source_kind:onchain?'issuance_only':issuance?'issuance_only':'coverage_only',numeric_vs_null:onchain?'numeric':'null',reserve_asset_bucket:'other',...(publicSymbol?{reserve_public_symbol:publicSymbol}:{})});
  }
  const heartbeat = feed.heartbeat ?? DEFAULT_HEARTBEAT_S;
  const reserveUnit = feed.reserveUnit ?? feed.asset;
  const budget = startBudget(INTENT);
  const feedDeadline = budget.deadline;
  const fetchedAt = new Date().toISOString();
  const rpcs = CHAIN_RPCS.ethereum;
  let dec: Awaited<ReturnType<typeof quorumCall>>;
  try {
    dec = await quorumCall(rpcs, DECIMALS_SEL, feed.proxy, "decimals()", feedDeadline, true);
  } catch (e) {
    if (e instanceof QuorumShortfall) return reserveLimitationAnswer(feed, e, budget, fetchedAt);
    throw e;
  }
  const decimals = Number(BigInt(dec.result));
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw upstreamUnavailable("FEED_BAD_BODY", `the feed reported implausible decimals (${decimals})`);
  }
  let round: Awaited<ReturnType<typeof quorumCall>>;
  try {
    round = await quorumCall(rpcs, LATEST_ROUND_SEL, feed.proxy, "latestRoundData()", feedDeadline, true);
  } catch (e) {
    if (e instanceof QuorumShortfall) return reserveLimitationAnswer(feed, e, budget, fetchedAt);
    throw e;
  }
  const data = parseRoundData(round.result);
  if (data.answer <= 0n) throw unprocessable("NO_USABLE_ATTESTATION", "the feed's latest round carries a non-positive reserve; refusing to serve it");
  // Micro-units of the underlying: answer x 10^(6 - decimals).
  let micro: bigint;
  let remainder = 0n;
  if (decimals <= 6) {
    micro = data.answer * 10n ** BigInt(6 - decimals);
  } else {
    const div = 10n ** BigInt(decimals - 6);
    micro = data.answer / div;
    remainder = data.answer % div;
  }
  if (micro < 1n || micro > 10n ** 18n) {
    throw unprocessable("OUT_OF_CONTRACT_RANGE", `the attestation is ${micro} micro-units, outside the contract range [1, 1e18]; refusing to serve it wrong`);
  }
  const updatedIso = new Date(data.updatedAt * 1000).toISOString();
  const ageS = Math.max(0, Math.floor(Date.now() / 1000) - data.updatedAt);
  const stale = ageS > heartbeat;
  if (stale && feed.refuseStale) {
    throw upstreamUnavailable("STALE_ATTESTATION", `the ${feed.asset} feed's latest attestation is ${Math.floor(ageS / 3600)}h old, older than its ${Math.floor(heartbeat / 3600)}h heartbeat; refusing to serve a stale reserve`);
  }
  const asOf = new Date().toISOString();
  const human = Number(data.answer) / 10 ** decimals;
  let ethereumSupply: number | null = null;
  let supplyEvidence: unknown = null;
  const token = ETHEREUM_TOKENS[key];
  try {
    if (!token) throw new Error("no verified Ethereum issuance binding");
    const supplyDeadline = Date.now() + 900;
    const [supply, tokenDec] = await Promise.all([
      quorumCall(rpcs, "0x18160ddd", token.address, "token totalSupply()", supplyDeadline),
      quorumCall(rpcs, DECIMALS_SEL, token.address, "token decimals()", supplyDeadline),
    ]);
    if (!/^0x[0-9a-f]{64}$/.test(supply.result) || !/^0x[0-9a-f]{64}$/.test(tokenDec.result) || Number(BigInt(tokenDec.result)) !== token.decimals) throw new Error("token read invalid");
    ethereumSupply = Number(BigInt(supply.result)) / 10 ** token.decimals;
    if (!Number.isFinite(ethereumSupply) || ethereumSupply <= 0) throw new Error("token supply invalid");
    supplyEvidence = { address: token.address, decimals: token.decimals, raw_supply: BigInt(supply.result).toString(), raw_bodies: { supply: supply.bodies, decimals: tokenDec.bodies }, scope: "Ethereum native ERC20 issuance only; excludes other chains" };
  } catch {
    ethereumSupply = null;
    supplyEvidence = { status: "unavailable", reason: token ? "token_supply_quorum_unavailable" : "no_verified_ethereum_issuance_binding" };
  }
  const computedRatio = ethereumSupply === null ? null : human / ethereumSupply * 100;
  const ethereumRatio = computedRatio !== null && Number.isFinite(computedRatio) ? computedRatio : null;
  const evidence = JSON.stringify({ asset: feed.asset, feed: feed.feedName, issuer: feed.issuer ?? null, proxy: feed.proxy,
    // The contract's off-chain field "source" is served as source_feed because
    // the response envelope reserves "source"; this key records that mapping.
    field_mapping: { source: "source_feed" },
    feed_registry: "https://reference-data-directory.vercel.app/feeds-mainnet.json (expanded 2026-11-25)",
    reserve_unit: reserveUnit,
    as_of: asOf, round_id: data.roundId.toString(), answer_raw: data.answer.toString(), feed_decimals: decimals,
    updated_at: updatedIso, age_seconds: ageS, heartbeat_seconds: heartbeat, stale,
    micro_units: micro.toString(), micro_remainder: remainder.toString(),
    derivation: "attested_reserve = answer x 10^(6 - feed_decimals), floored with the remainder disclosed",
    ethereum_supply: supplyEvidence, reserve_vs_ethereum_supply_pct: ethereumRatio, collateral_ratio_pct: null,
    raw_bodies: { decimals: dec.bodies, round: round.bodies }, fetched_at: fetchedAt });
  const receipt = makeReceipt(INTENT, `ethereum RPC quorum, Chainlink PoR ${feed.proxy}`, evidence, "Chainlink Proof of Reserve via 2-of-N RPC quorum; micro-unit derivation disclosed");
  receipt.fetched_at = fetchedAt;
  // A storage failure must not turn a reserve we did read into a 5xx: the number is the answer, and the receipt is its
  // evidence. Serve the number with receipt_status persist_failed and no receipt id, exactly as the limitation path
  // and the other handlers in this repo do - an id that resolves to nothing is worse than no id at all.
  let receiptStatus = "stored";
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    receiptStatus = "persist_failed";
  }
  const servedReceipt = receiptStatus === "stored" ? receipt : unstoredReceipt(receipt);
  const answer = `${feed.asset} attested reserve: ${exactReserveText(data.answer, decimals)} ${reserveUnit} (${micro.toString()} micro-units) per the Chainlink ${feed.feedName} feed${feed.issuer ? ` (issuer ${feed.issuer})` : ""}, round ${data.roundId}, attested ${updatedIso} (${Math.floor(ageS / 3600)}h ago${stale ? `, OLDER than the ${heartbeat / 3600}h heartbeat` : ""}). ` +
    `${ethereumSupply === null ? "Ethereum total supply unavailable; no ratio asserted. " : `Ethereum total supply ${ethereumSupply} ${feed.asset}; reserve versus Ethereum-only supply ${ethereumRatio}%. `}This is not a global collateral ratio; collateral_ratio_pct is null. ${token ? "The reserve feed covers wider issuance and other native chains are excluded from the supply denominator. " : "No verified Ethereum issuance token binding is configured for this asset. "} Supply is read at latest while the reserve is the timestamped feed attestation, not a time-matched solvency audit. ` +
    `Read on ethereum mainnet through the RPC quorum; this is the feed's own attestation, not an independent audit.${remainder ? ` Micro-unit remainder floored: ${remainder}.` : ""}${feed.note ? ` ${feed.note}` : ""}`;
  return withAnswerClass(envelope(INTENT, {
    attested_reserve: Number(micro),
    asset: feed.asset,
    reserve_units: human, reserve_unit: reserveUnit, ethereum_total_supply: ethereumSupply,
    reserve_vs_ethereum_supply_pct: ethereumRatio, collateral_ratio_pct: null,
    supply_scope: "Ethereum native ERC20 issuance only, excludes other chains",
    round_id: data.roundId.toString(), updated_at: updatedIso, feed_age_seconds: ageS, heartbeat_seconds: heartbeat,
    block: `round ${data.roundId}, attested ${updatedIso}`,
    receipt_status: receiptStatus,
    // The contract's off-chain field is named "source"; the envelope
    // reserves that key, so it is served as source_feed and mapped in
    // the evidence.
    source_feed: `Chainlink ${feed.feedName} feed ${feed.proxy} via ethereum RPC quorum; fetched ${fetchedAt}`,
  }, servedReceipt as unknown as ReturnType<typeof makeReceipt>, { answer, verdict: "verified", confidence: 0.9,
    source: `Chainlink ${feed.feedName} ${feed.proxy} via ethereum RPC quorum (${rpcs.join(", ")}); fetched ${fetchedAt}${receiptStatus === "stored" ? "" : "; the receipt could not be persisted, so the evidence digest travels in the body only"}` }), INTENT, {asset_known:true,source_kind:"por_feed",numeric_vs_null:"numeric",reserve_asset_bucket:["WBTC","cbBTC","TUSD"].includes(feed.asset)?feed.asset:"other"});
}
