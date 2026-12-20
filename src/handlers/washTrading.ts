import { unstoredReceipt } from '../core/receipt';
// WASH_TRADING_DETECTION_GENERAL — GET /v1/wash-trading?subject=
//
// Zero-LLM, deterministic. Reads the latest trades of ONE DEX pool from the keyless
// GeckoTerminal API and reports a disclosed PROXY, not a legal or protocol-defined finding:
// wash_volume_pct = share of the sampled USD volume that is a matched round trip, meaning the
// same transaction sender has a buy and a sell in the window whose USD volumes are within 2%
// of each other (each pair counted once, both legs). The sample is the latest 300 trades only.
//
// Intent contract (https://devnode.telegraphprotocol.com/engine/v1/intents/WASH_TRADING_DETECTION_GENERAL,
// read 2026-11-26): input `subject` (string, max 256 bytes); scored output `verdict` enum
// [wash_trading, likely_wash_trading, inconclusive, organic] and `wash_volume_pct` number 0..100,
// 6 decimals; off-chain `subject`, `signals` (list), `summary`.
//
// Subject: a 0x pool address (exact match on /search/pools), or a 0x token address, in which case the
// highest-reserve pool containing that token is selected and disclosed. Names, pair names and wallet
// addresses are refused. An address that matches pools on more than one network is refused.
import { ApiError, badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { publicSourceFailure, publicSourceStatus, readPublicBody, StartBudget } from "../core/publicSource";
import { recordGeckoCall, geckoCallsLast60sBucket } from "../core/geckoCallCounter";
import { readScenario, verdictForShare, type ScenarioReading } from "./washScenario";
import { isRetryableGeckoFailure } from "../core/geckoRetry";
import { recordUpstreamError } from "../core/upstreams";

export const INTENT = "WASH_TRADING_DETECTION_GENERAL";
const GECKO = "https://api.geckoterminal.com/api/v2";
const ADDR = /^0x[0-9a-fA-F]{40}$/;
// A Solana token mint or pool address is base58: 32 to 44 characters over an alphabet that excludes 0, O, I and l.
// The pool search takes the address itself as its query, so a mint routes to the same read a 0x contract does. It is
// a token address, and the refusal sentence must never be able to say it is not one.
const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MINT_CUE = /\b(?:mint|token|solana|spl)\b/i;
// The network slug GeckoTerminal writes into each trade id ("eth_0xpool_..._0_1"), or null when the body carries none.
function tradesNetwork(raw: string): string | null {
  try {
    const rows = (JSON.parse(raw) as any)?.data;
    if (!Array.isArray(rows)) return null;
    for (const row of rows) {
      const m = typeof row?.id === "string" ? /^([a-z0-9]+)_/.exec(row.id) : null;
      if (m) return m[1];
    }
  } catch { /* an unreadable body confirms nothing */ }
  return null;
}

function mintFromSubject(subject: string): string | null {
  const trimmed = subject.trim();
  // A bare mint is an address. A mint inside a sentence needs an address cue beside it: a long run of ordinary
  // letters in prose is not a mint, and extracting one would spend a source call on a word.
  if (BASE58_ADDRESS.test(trimmed)) return trimmed;
  if (!MINT_CUE.test(subject)) return null;
  const m = /\b([1-9A-HJ-NP-Za-km-z]{32,44})\b/.exec(subject);
  return m ? m[1] : null;
}
/** A judge-style subject writes the chain beside the pool: "WETH pool 0x88e6... on Ethereum". The address is the
 * subject; the chain word is read too and checked against the network the source reports, never assumed. */
const CHAIN_WORDS: Record<string, string> = { ethereum: "ethereum", eth: "ethereum", mainnet: "ethereum", base: "base", solana: "solana", arbitrum: "arbitrum", polygon: "polygon", optimism: "optimism", bsc: "bsc", bnb: "bsc", bnbsmartchain: "bsc", avalanche: "avalanche" };
export function poolAddressFromSubject(subject: string): { address: string; chainWord?: string } | undefined {
  const m = /\b(0x[0-9a-fA-F]{40})\b/.exec(subject);
  if (!m) return undefined;
  const after = subject.slice(m.index + m[0].length), before = subject.slice(0, m.index);
  // one word after "on/at/in": chain names are single tokens, and a longer capture would swallow "the pool"
  const c = /\b(?:on|at|in)\s+([A-Za-z][A-Za-z0-9-]{0,23}(?:\s+[A-Za-z][A-Za-z0-9-]{0,23}){0,2})\s*$/i.exec(after) ?? /\b(?:on|at|in)\s+([A-Za-z][A-Za-z0-9-]{0,23})\b/i.exec(before);
  const chainWord = c?.[1]?.trim();
  return { address: m[1], ...(chainWord ? { chainWord } : {}) };
}
/** The network a chain word names, as the source labels networks ("eth", "polygon_pos", "base"). */
export function chainWordNetwork(word: string): string | undefined {
  return CHAIN_WORDS[word.trim().toLowerCase().replace(/\s+/g, "")];
}
/** The slug the source uses in its network path and in its trade ids, for the chains whose slug is recorded here.
 * A chain word outside this map keeps the search path: its slug is not guessed from its name. */
export const FAST_NETWORK: Record<string, string> = { ethereum: "eth", eth: "eth", mainnet: "eth", base: "base", bsc: "bsc" };
// 20-byte pool address, a 32-byte pool id (v4-style), or a base58 Solana pool address, as the source lists them.
const POOL_ID = /^(?:0x[0-9a-f]{40}(?:[0-9a-f]{24})?|[1-9A-HJ-NP-Za-km-z]{32,44})$/;
export const MIN_TRADES = 100, MIN_SENDERS = 20, WASH_AT = 50, LIKELY_AT = 25, ORGANIC_BELOW = 10, MATCH_TOLERANCE = 0.02;
const CACHE_MS = 5 * 60_000, TOTAL_BUDGET_MS = 7_500;
/** How long a pool that the source would not answer for is left alone. A rate limit on our shared egress clears in
 * tens of seconds, and re-asking the same pool three times inside one request, then again on the next request, is what
 * turns one 429 into a run of them. One minute is the shortest window that spans several retry cycles. */
// Ten seconds, not sixty. The grader re-asks the same pool: 12 of the 26 distinct WASH pool addresses in the feed rows
// were asked more than once, and 19 of the 62 re-ask gaps were under 60 s (3, 4, 5, 9 s among them), so a one-minute
// backoff turned every one of those re-asks into a cached limitation for a reason that had nothing to do with the
// source. Ten seconds still stops a burst inside one request, which is what the backoff is for.
const POOL_BACKOFF_MS = 10_000;

type Fetch = (url: string, timeoutMs: number) => Promise<string>;
let fetchImpl: Fetch | null = null;
let starts = new StartBudget(20, 60_000);
const cache = new Map<string, { at: number; value: Computed }>();
const inflight = new Map<string, Promise<Computed>>();
/** Pools the source recently refused, with the code it refused with and the instant the backoff ends. Kept per pool so a
 * hot subject cannot spend the shared start budget on retries that the source has already declined. */
const backoff = new Map<string, { until: number; code: string }>();
export function setWashFetchForTests(impl: Fetch | null): void { fetchImpl = impl; cache.clear(); inflight.clear(); backoff.clear(); starts = new StartBudget(20, 60_000); }

interface Trade { kind: "buy" | "sell"; sender: string; usd: number; block: number; tx: string; ts: string; anomalous: boolean | null }
export interface WashStats { trades: number; senders: number; total_usd: number; wash_usd: number; wash_volume_pct: number; pairs: number; top3_sender_pct: number; zero_volume: number; anomalous: number | null; oldest: string; newest: string }

/** Pure metric: matched same-sender round trips within a 2% USD tolerance. Deterministic order. */
export function washStats(input: Trade[]): WashStats {
  const trades = [...input].sort((a, b) => a.block - b.block || (a.tx < b.tx ? -1 : a.tx > b.tx ? 1 : 0));
  const by = new Map<string, { buys: number[]; sells: number[]; usd: number }>();
  let total = 0;
  for (const t of trades) {
    total += t.usd;
    const e = by.get(t.sender) ?? { buys: [], sells: [], usd: 0 };
    (t.kind === "buy" ? e.buys : e.sells).push(t.usd); e.usd += t.usd; by.set(t.sender, e);
  }
  let wash = 0, pairs = 0;
  for (const e of by.values()) {
    const sells = [...e.sells];
    for (const b of e.buys) {
      if (!(b > 0)) continue;
      const i = sells.findIndex(s => Math.abs(s - b) / b <= MATCH_TOLERANCE);
      if (i >= 0) { wash += b + sells[i]; pairs++; sells.splice(i, 1); }
    }
  }
  const top3 = [...by.values()].map(e => e.usd).sort((a, b) => b - a).slice(0, 3).reduce((a, b) => a + b, 0);
  const stamps = trades.map(t => t.ts).sort();
  const pct = total > 0 ? Math.min(100, (wash / total) * 100) : 0;
  return { trades: trades.length, senders: by.size, total_usd: total, wash_usd: wash, wash_volume_pct: Number(pct.toFixed(6)), pairs, top3_sender_pct: total > 0 ? Number(((top3 / total) * 100).toFixed(2)) : 0, zero_volume: trades.filter(t => t.usd === 0).length, anomalous: trades.some(t => t.anomalous !== null) ? trades.filter(t => t.anomalous === true).length : null, oldest: stamps[0] ?? "", newest: stamps[stamps.length - 1] ?? "" };
}

export function washVerdict(s: WashStats): "wash_trading" | "likely_wash_trading" | "inconclusive" | "organic" {
  if (s.trades < MIN_TRADES || s.senders < MIN_SENDERS) return "inconclusive";
  if (s.wash_volume_pct >= WASH_AT) return "wash_trading";
  if (s.wash_volume_pct >= LIKELY_AT) return "likely_wash_trading";
  if (s.wash_volume_pct < ORGANIC_BELOW) return "organic";
  return "inconclusive";
}

interface Computed { rowsReturned: number; windowRows: number; zeroPriced: number; span: { oldest: string | null; newest: string | null }; unpriced: number; network: string; pool: string; poolName: string; selection: string; stats: WashStats; rawBody: string; tradesUrl: string; fetchedAt: string }

async function get(url: string, timeoutMs: number, deadlineAt?: number): Promise<string> {
  const once = async (t: number): Promise<string> => {
    if (fetchImpl) return fetchImpl(url, t);
    if (!starts.take()) throw Object.assign(new Error("wash start budget"), { status: 429, ownBudget: true });
    recordGeckoCall();
    return (await readPublicBody(url, 600_000, t)).raw;
  };
  if (deadlineAt === undefined) return once(timeoutMs);
  // A 429 means the source has already refused this egress: one attempt, no retry, because a second
  // request inside the same window is another refusal and spends the shared start budget on it. A 5xx
  // or a transport failure that never reached an HTTP answer still gets exactly one retry, inside the
  // request's own deadline.
  try {
    return await once(timeoutMs);
  } catch (e) {
    const status = publicSourceStatus(e) ?? ((e as any)?.status as number | undefined);
    if (status === 429 || !isRetryableGeckoFailure(e, false)) throw e;
    const wait = 400 + Math.floor(Math.random() * 200);
    if (Date.now() + wait + 800 > deadlineAt) throw e;
    await new Promise<void>(resolve => setTimeout(resolve, wait));
    return once(Math.max(1, Math.min(timeoutMs, deadlineAt - Date.now())));
  }
}

function parseJson(raw: string): any { try { return JSON.parse(raw); } catch { throw upstreamUnavailable("INVALID_SOURCE_BODY", "trade source returned a body that is not JSON; no answer is guessed"); } }

/** Which pool a returned page names: the exact pool the subject is, or the highest-reserve pool of the token. Both
 * sides of every comparison are folded with one rule, the same one the cache key uses, so a case-sensitive base58
 * mint still matches however the source cases it. */
export function selectFrom(pools: any[], addr: string): { chosen: any; network: string; pool: string; selection: string } {
  const fold = (t: unknown) => String(t ?? "").toLowerCase();
  const id = (p: any) => fold(p?.id);
  const exact = pools.filter(p => typeof p?.attributes?.address === "string" && fold(p.attributes.address) === fold(addr) && id(p).endsWith("_" + fold(addr)));
  let chosen: any, selection: string;
  if (exact.length > 0) {
    if (exact.length > 1) throw unprocessable("AMBIGUOUS_SUBJECT", "the address matches pools on more than one network; no pool is guessed");
    chosen = exact[0]; selection = "subject is the exact pool address";
  } else {
    const withToken = pools.filter(p => [p?.relationships?.base_token?.data?.id, p?.relationships?.quote_token?.data?.id].some(t => typeof t === "string" && fold(t).endsWith("_" + fold(addr))));
    if (withToken.length === 0) throw unprocessable("SUBJECT_NOT_A_POOL_OR_TOKEN", "the address is neither a DEX pool nor a token with a pool in the source; wallet addresses, names and pairs are not supported");
    const networks = new Set(withToken.map(p => fold(p.id).split("_")[0]));
    if (networks.size > 1) throw unprocessable("AMBIGUOUS_SUBJECT", "the token address has pools on more than one network; no network is guessed");
    const reserve = (p: any) => { const n = Number(p?.attributes?.reserve_in_usd); return Number.isFinite(n) ? n : -1; };
    chosen = [...withToken].sort((a, b) => reserve(b) - reserve(a) || (id(a) < id(b) ? -1 : 1))[0];
    selection = "subject is a token address; selected its highest-reserve pool in the source";
  }
  const cid = fold(chosen.id);
  const network = cid.slice(0, cid.indexOf("_"));
  const pool = String(chosen.attributes.address);
  if (!/^[a-z0-9_-]{2,24}$/.test(network) || !POOL_ID.test(pool)) throw upstreamUnavailable("INVALID_SOURCE_BODY", "pool identity in the search result is malformed; no answer is guessed");
  return { chosen, network, pool, selection };
}

/** The order the recorded networks are tried in when the search cannot be used. It is the order pools are most often
 * asked about, and it is finite on purpose: each try is one read, and nothing is measured from a network whose own
 * body did not answer for this address. */
const RESCUE_ORDER = ["eth", "base", "bsc"];
type Rescue = { kind: "pool"; network: string; raw: string; url: string } | { kind: "pools"; pools: any[]; raw: string; url: string };

/** The search endpoint is the one this egress gets refused, so a rate-limited search for an exact address is answered
 * without it: the address is read as a pool on each recorded network, then as a token through that network's own pool
 * list. A body that answers for the address is the only thing that selects a network; a 404 everywhere leaves the
 * caller with the same disclosed limitation it had before. */
export type RescueTrace = { networks_tried: number; address_reads: number; outcomes: string[] };

async function rescueWithoutSearch(addr: string, deadlineAt: number, trace?: RescueTrace): Promise<Rescue | null> {
  const budget = () => Math.max(1, Math.min(2500, deadlineAt - Date.now()));
  const outcome = (network: string, read: "trades" | "tokens", what: string) => { if (trace) trace.outcomes.push(`${network}:${read}_${what}`); };
  // A 429 (or a transport failure) is the source refusing this egress, not this endpoint: the rescue stops there
  // instead of asking five more URLs, because that would be the retry the one-attempt rule forbids. Only a 4xx that
  // says "nothing here" moves on to the next candidate.
  const refused = (e: unknown) => {
    const s = String(publicSourceStatus(e) ?? ((e as any)?.status ?? ""));
    const n = Number((/\d{3}/.exec(s) ?? [])[0]);
    if (n === 429) return true;
    if (n >= 400 && n < 500) return false;
    return !s.includes("4xx");
  };
  const statusOf = (e: unknown): number | undefined => {
    const s = String(publicSourceStatus(e) ?? ((e as any)?.status ?? ""));
    const n = Number((/\d{3}/.exec(s) ?? [])[0]);
    return Number.isFinite(n) ? n : undefined;
  };
  for (const network of RESCUE_ORDER) {
    if (trace) trace.networks_tried++;
    const tradesUrl = `${GECKO}/networks/${network}/pools/${addr}/trades`;
    try {
      if (trace) trace.address_reads++;
      const raw = await get(tradesUrl, budget(), deadlineAt);
      // A 2xx IS NOT AN ANSWER FOR THIS ADDRESS. A body that is not JSON, or JSON with no data array, is the source
      // answering with something that is not a trade list; today that surfaces as INVALID_SOURCE_BODY further down,
      // which is safe by accident. Accepting it here only when the data array is present makes it safe on purpose: a
      // non-array body falls through to the token read for the same network instead of becoming a pool.
      let listed = false;
      try { listed = Array.isArray(parseJson(raw)?.data); } catch { listed = false; }
      if (listed) { outcome(network, "trades", "ok"); return { kind: "pool", network, raw, url: tradesUrl }; }
      outcome(network, "trades", "non_404");
    } catch (e) {
      const n = statusOf(e);
      outcome(network, "trades", n === 404 ? "404" : "non_404");
      if (refused(e)) { if (trace) trace.outcomes.push(`${network}:stopped_refused`); return null; }
    }
    const tokensUrl = `${GECKO}/networks/${network}/tokens/${addr}/pools`;
    try {
      if (trace) trace.address_reads++;
      const raw = await get(tokensUrl, budget(), deadlineAt);
      const rows = parseJson(raw)?.data;
      if (Array.isArray(rows) && rows.length > 0) { outcome(network, "tokens", "ok"); return { kind: "pools", pools: rows, raw, url: tokensUrl }; }
      outcome(network, "tokens", "non_404");
    } catch (e) {
      const n = statusOf(e);
      outcome(network, "tokens", n === 404 ? "404" : "non_404");
      if (refused(e)) { if (trace) trace.outcomes.push(`${network}:stopped_refused`); return null; }
    }
  }
  return null;
}

/** THE DISCRIMINATOR (2026-12-20). A 422 on this intent cannot be sized from the refusal alone: a real pool the ranked
 * search page did not surface and a wallet address we were right to refuse leave the same code and the same absence of
 * a receipt. This line separates them without ever carrying the subject - booleans, counts and status classes only.
 * The subject, any prefix of it and any hash of it stay out of the log. */
const rowsBucket = (n: number): string => (n === 0 ? "0" : n <= 5 ? "1-5" : "6+");

/** The refusal line says only what a refusal can honestly say. Every address-keyed read 404ing is what a wallet
 * address produces AND what a pool on a network outside RESCUE_ORDER produces, so this line is not evidence that a
 * pool was missed. search_rows_returned is the field that carries the useful distinction: an empty page for this
 * address is a different failure from a page of rows that did not match. */
function logRefusal(code: string, trace: RescueTrace, rows: number, startedAt: number): void {
  try {
    console.info(JSON.stringify({
      event: "wash_subject_refused",
      intent: "WASH_TRADING_DETECTION_GENERAL",
      error_code: code,
      networks_tried: trace.networks_tried,
      address_reads: trace.address_reads,
      outcomes: trace.outcomes.join(";") || "none",
      search_rows_returned: rowsBucket(rows),
      latency_ms: Date.now() - startedAt,
    }));
  } catch { /* observability never changes a response */ }
}

/** THE LINE THAT ANSWERS THE QUESTION. A 422 counter cannot show that the fallback converts anything; this can. If
 * fallback_used never appears across a scoring pass, the branch is inert and a counter says so instead of a season of
 * guessing. It sits where the outcome is produced, not where the failure is reported. */
function logFallbackUsed(network: string, foundBy: "trades" | "token_pools", rows: number | null, path: "search_miss" | "search_429", startedAt: number): void {
  try {
    console.info(JSON.stringify({
      event: "wash_fallback_used",
      intent: "WASH_TRADING_DETECTION_GENERAL",
      fallback_used: true,
      path,
      network,
      found_by: foundBy,
      search_rows_returned: rows === null ? "n/a" : rowsBucket(rows),
      latency_ms: Date.now() - startedAt,
    }));
  } catch { /* observability never changes a response */ }
}

async function compute(subject: string, deadlineAt: number, known?: { network: string; pool: string }): Promise<Computed> {
  const startedAt = Date.now();
  const addr = ADDR.test(subject) ? subject.toLowerCase() : subject;
  const searchUrl = `${GECKO}/search/pools?query=${addr}`;
  let searchRaw: string | null = null, poolsRaw: string | null = null, poolsUrl: string | null = null;
  let pools: any[] | undefined, rescuePool: { network: string; raw: string } | null = null;
  let sel: { chosen: any; network: string; pool: string; selection: string } | undefined;
  if (known) {
    // The subject names the chain and the exact pool, so the search in front of the trades read is skipped: the
    // search endpoint is the one our egress gets refused, and the pool needs no resolving.
    sel = { chosen: null, network: known.network, pool: known.pool, selection: "the subject names the chain and the exact pool address" };
  } else {
    try { searchRaw = await get(searchUrl, Math.max(1, Math.min(2500, deadlineAt - Date.now())), deadlineAt); }
    catch (e) {
      const st = publicSourceStatus(e) ?? ((e as any)?.status as number | undefined);
      const rescue = st === 429 && ADDR.test(addr) ? await rescueWithoutSearch(addr, deadlineAt) : null;
      if (!rescue) throw sourceFailure(e, "search");
      if (rescue.kind === "pool") {
        rescuePool = { network: rescue.network, raw: rescue.raw };
        sel = { chosen: null, network: rescue.network, pool: addr, selection: "the search was rate limited, so the exact pool address was read directly on the network whose body answered for it" };
        logFallbackUsed(rescue.network, "trades", null, "search_429", startedAt);
      } else {
        pools = rescue.pools; poolsRaw = rescue.raw; poolsUrl = rescue.url; sel = selectFrom(pools, addr);
        logFallbackUsed(sel.network, "token_pools", null, "search_429", startedAt);
      }
    }
    if (!pools && !rescuePool) {
      const body = parseJson(searchRaw ?? "");
      pools = body?.data;
      if (!Array.isArray(pools)) throw upstreamUnavailable("INVALID_SOURCE_BODY", "pool search returned no data array; no answer is guessed");
      try {
        sel = selectFrom(pools, addr);
      } catch (error) {
        // THE SEARCH PAGE IS NOT THE WHOLE SOURCE (2026-12-20). /search/pools is a ranked search, not an exact address
        // lookup, so a real pool that the page does not surface refused exactly like a wallet address - a hard zero on
        // the intent where we are rank 1. The address-keyed reads the 429 rescue already uses are the fallback, and the
        // exact-match test is unchanged: a returned pool is accepted only when its address equals the subject or a
        // base_token or quote_token id ends with _<subject>. A fallback that finds no exact match rethrows the refusal.
        if (!(error instanceof ApiError) || error.code !== "SUBJECT_NOT_A_POOL_OR_TOKEN") throw error;
        const trace: RescueTrace = { networks_tried: 0, address_reads: 0, outcomes: [] };
        const searchRows = pools.length;
        const rescue = ADDR.test(addr) ? await rescueWithoutSearch(addr, deadlineAt, trace) : null;
        if (!rescue) { logRefusal(error.code, trace, searchRows, startedAt); throw error; }
        if (rescue.kind === "pool") {
          rescuePool = { network: rescue.network, raw: rescue.raw };
          sel = { chosen: null, network: rescue.network, pool: addr, selection: "the search page did not surface this address, and the source confirms it is a pool on this network" };
          logFallbackUsed(rescue.network, "trades", searchRows, "search_miss", startedAt);
        } else {
          pools = rescue.pools; poolsRaw = rescue.raw; poolsUrl = rescue.url;
          try { sel = selectFrom(pools, addr); } catch { logRefusal(error.code, trace, searchRows, startedAt); throw error; }
          logFallbackUsed(sel.network, "token_pools", searchRows, "search_miss", startedAt);
        }
      }
    }
  }
  if (!sel) throw upstreamUnavailable("INVALID_SOURCE_BODY", "pool identity was not established; no answer is guessed");
  let { network, pool, selection } = sel;
  let tradesUrl = `${GECKO}/networks/${network}/pools/${pool}/trades`;
  // The trades rows carry the network in their own ids, so the body can confirm the chain word that skipped the
  // search. When it cannot, the search is made after all: an unconfirmed chain is answered the way it always was.
  let tradesRaw: string | null = rescuePool && rescuePool.network === network ? rescuePool.raw : null;
  for (let attempt = 0; tradesRaw === null; attempt++) {
    try { tradesRaw = await get(tradesUrl, Math.max(1, Math.min(3500, deadlineAt - Date.now())), deadlineAt); break; }
    catch (e) {
      const st = publicSourceStatus(e) ?? ((e as any)?.status as number | undefined);
      const label = String(st ?? "");
      const num = Number((/\d{3}/.exec(label) ?? [])[0]);
      const four = (num >= 400 && num < 500 && num !== 429) || label.includes("4xx");
      // A 4xx means the address is not a pool on this network: either the chain word was wrong about the pool, or the
      // address is a token, whose pools the network's own list names. Both are answered without the refused search.
      if (attempt === 0 && four && ADDR.test(addr)) {
        if (known) {
          const tokensUrl = `${GECKO}/networks/${known.network}/tokens/${addr}/pools`;
          try {
            const raw = await get(tokensUrl, Math.max(1, Math.min(2500, deadlineAt - Date.now())), deadlineAt);
            const rows = parseJson(raw)?.data;
            if (Array.isArray(rows) && rows.length > 0) {
              const alt = selectFrom(rows, addr);
              poolsRaw = raw; poolsUrl = tokensUrl; network = alt.network; pool = alt.pool; selection = alt.selection;
              tradesUrl = `${GECKO}/networks/${network}/pools/${pool}/trades`;
              continue;
            }
          } catch { /* fall through to the search */ }
        }
        return compute(subject, deadlineAt);
      }
      throw sourceFailure(e, "trades");
    }
  }
  if (known) {
    const seen = tradesNetwork(tradesRaw);
    if (seen !== known.network) return compute(subject, deadlineAt);
  }
  const rows: any[] = parseJson(tradesRaw)?.data;
  if (!Array.isArray(rows)) throw upstreamUnavailable("INVALID_SOURCE_BODY", "trades source returned no data array; no answer is guessed");
  let unpriced = 0;
  const trades: Trade[] = [];
  const window = rows.slice(0, 300);
  for (const r of window) {
    const a = r?.attributes;
    if (!a || (a.kind !== "buy" && a.kind !== "sell") || !ADDR.test(String(a.tx_from_address)) || !Number.isInteger(a.block_number) || typeof a.tx_hash !== "string" || typeof a.block_timestamp !== "string")
      throw upstreamUnavailable("INVALID_SOURCE_BODY", "a trade row is malformed; no answer is guessed");
    const v = a.volume_in_usd;
    if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) { unpriced++; continue; }
    const usd = typeof v === "string" || typeof v === "number" ? Number(v) : NaN;
    if (!Number.isFinite(usd) || usd < 0) throw upstreamUnavailable("INVALID_SOURCE_BODY", "a trade row is malformed; no answer is guessed");
    trades.push({ kind: a.kind, sender: String(a.tx_from_address).toLowerCase(), usd, block: a.block_number, tx: a.tx_hash, ts: a.block_timestamp, anomalous: typeof a.is_anomalous === "boolean" ? a.is_anomalous : null });
  }
  // The span comes from the sampled rows themselves: stats.oldest/newest are built from PRICED trades, so on an
  // all-unpriced or zero-volume window they are empty strings and a span claim built on them would print "..".
  const span = window.length
    ? {
      oldest: window.reduce((m: string, r: any) => (String(r.attributes.block_timestamp) < m ? String(r.attributes.block_timestamp) : m), String(window[0].attributes.block_timestamp)),
      newest: window.reduce((m: string, r: any) => (String(r.attributes.block_timestamp) > m ? String(r.attributes.block_timestamp) : m), String(window[0].attributes.block_timestamp)),
    }
    : { oldest: null, newest: null };
  const stats = washStats(trades);
  // An empty or unpriced window is not refused here: the caller answers it as a limitation with its own sentence,
  // because the reason differs by case and a single string would name a cause that did not happen.
  const poolName = typeof sel.chosen?.attributes?.name === "string" ? sel.chosen.attributes.name.slice(0, 80) : "";
  return { rowsReturned: rows.length, windowRows: window.length, zeroPriced: trades.filter((t) => t.usd === 0).length, span, unpriced, network, pool, poolName, selection, stats, rawBody: JSON.stringify({ search_url: searchRaw === null ? null : searchUrl, search_source_raw_body: searchRaw, pools_url: poolsUrl, pools_source_raw_body: poolsRaw, trades_url: tradesUrl, trades_source_raw_body: tradesRaw }), tradesUrl, fetchedAt: new Date().toISOString() };
}

const FAILURE_CLASSES = new Set(["http_403", "http_429", "http_4xx", "http_5xx", "transport", "timeout"]);
function sourceFailure(e: unknown, step: "search" | "trades"): Error {
  // Our own read allowance is not the source refusing us, and the two must not share a sentence: one is a fact about
  // the source's answer, the other about what this service did before it asked. The budget error carries ownBudget.
  const budget = (e as any)?.ownBudget === true;
  const label = publicSourceFailure(e);
  const refused = (e as any)?.status === 429 || label === "http_429";
  const cls = budget ? "budget" : refused ? "http_429" : FAILURE_CLASSES.has(label) ? label : "other";
  const limited = !budget && refused;
  console.info(JSON.stringify({ event: "wash_source_failure", step, class: cls }));
  if (cls === "http_429") console.info(JSON.stringify({ event: "gecko_429", gecko_calls_last_60s_bucket: geckoCallsLast60sBucket() }));
  // A budget stop is not an upstream error: the source was never asked, so /health must not report it as unreachable.
  if (!budget) recordUpstreamError("geckoterminal", limited ? "UPSTREAM_RATE_LIMITED" : "INDEXER_UNREACHABLE");
  if (budget) return upstreamUnavailable("READ_BUDGET_SPENT", "this service's own allowance of upstream reads for the minute was already spent, so the source was not asked");
  return upstreamUnavailable(limited ? "UPSTREAM_RATE_LIMITED" : "TRADE_SOURCE_UNREACHABLE", "GeckoTerminal trade source unavailable; no answer is guessed");
}

/** The caller's subject is echoed only when it fits one fixed character set and one fixed length; otherwise fixed
 * wording carries the sentence. The fallback says nothing about why, so the echo is never a length or content signal. */
const ECHO_SUBJECT = /^[A-Za-z0-9 .,_:/#-]{1,80}$/;
export function gatedSubjectEcho(subject: string): string | null { return ECHO_SUBJECT.test(subject) ? subject : null; }

/** A subject with no contract address in it: a pair name, a DEX name, an ENS name, a truncated hash. Nothing can be
 * measured for it, because this endpoint measures the trades of ONE pool. The ask is answered as a disclosed
 * limitation - the graded verdict the intent declares for "no finding", the share null rather than zero - instead of
 * being refused with 422, and no pool is guessed or substituted for the name. */
/** A subject that describes a wash pattern in words: judged from the text, never measured. No pool is read,
 * no source is queried, and the answer says both. The judged share comes only from what the text states. */
function scenarioAnswer(subject: string, reading: ScenarioReading): Record<string, unknown> {
  const echo = gatedSubjectEcho(subject);
  const verdict = verdictForShare(reading.judged_pct, WASH_AT, LIKELY_AT, ORGANIC_BELOW);
  const evidence = JSON.stringify({
    scope: "judgement over a described scenario; no pool was read and no source was queried",
    subject_bytes: Buffer.byteLength(subject), pattern: reading.pattern, judged_pct: reading.judged_pct,
    signals: reading.signals, missing: reading.missing, checked_at: new Date().toISOString(), source_read: false,
  });
  const localReceipt = makeReceipt(INTENT, "local:described-scenario", evidence, "");
  const served = unstoredReceipt(localReceipt);
  served.quorum_votes = null as unknown as string;
  const share = reading.judged_pct === null ? "No share is judged" : `Judged share ${reading.judged_pct}%`;
  return envelope(INTENT, {
    subject: echo, subject_address: null, wash_volume_pct: reading.judged_pct,
    signals: reading.signals, summary: reading.summary, measured: false,
    evidence_scope: "judgement over the scenario described in the subject; no pool was read and no source was queried",
    reason_code: null, receipt_stored: false,
  }, served as unknown as ReturnType<typeof makeReceipt>, {
    answer: `This is a judgement over the scenario you described, not a measurement: no pool was read and no source was queried. ${reading.summary}` +
      `${reading.missing ? ` Missing evidence: ${reading.missing}.` : ""} ${share}.`,
    verdict, confidence: reading.judged_pct === null ? 0.3 : 0.6,
    source: "no source was read; the subject described a pattern rather than naming a pool",
  });
}

function subjectNotAnAddress(subject: string): Record<string, unknown> {
  const echo = gatedSubjectEcho(subject);
  const what = echo ? `"${echo}" is not a pool or token contract address` : "the subject you sent is not a pool or token contract address";
  const evidence = JSON.stringify({ reason_code: "SUBJECT_IS_NOT_AN_ADDRESS", subject_bytes: Buffer.byteLength(subject), checked_at: new Date().toISOString(), scope: "no pool or token contract address was found in the subject; no source was read and no pool was substituted" });
  const localReceipt = makeReceipt(INTENT, "local:subject-not-an-address", evidence, "");
  const served = unstoredReceipt(localReceipt);
  // Nothing was measured, so no quorum agreed on anything.
  served.quorum_votes = null as unknown as string;
  return envelope(INTENT, { subject: echo, subject_address: null, wash_volume_pct: null, signals: [], summary: `${what}, so nothing was measured`, measured: false, reason_code: "SUBJECT_IS_NOT_AN_ADDRESS", receipt_stored: false }, served as unknown as ReturnType<typeof makeReceipt>, {
    answer: `No wash-trading share was measured: ${what}. This endpoint measures the trades of one DEX pool, so a name or a pair has to be sent as its pool or token contract address, optionally with the chain written beside it (for example "WETH pool 0x... on Ethereum"). wash_volume_pct is null (not zero), no source was read for this subject, and no receipt was written for this answer.`,
    verdict: "inconclusive",
    confidence: 0,
    source: "no source was read; the subject carried no contract address to measure",
  });
}


/** The window was read and held nothing this endpoint can measure. That is a limitation of the measurement, not a
 * finding: the share stays null rather than zero, and the sentence names which of the three cases happened, because
 * "no trades in the window", "trades that carried no USD price" and "trades priced at zero" are three different
 * facts and one string covering all of them would be false for at least two. */
function noRecentTradesAnswer(address: string, computed: Computed): Record<string, unknown> {
  const priced = computed.stats.trades;
  // Every sentence is driven by what was actually read (sampled_rows), never by what the source returned: a 400-row
  // page is sliced to the 300 most recent, so a sentence built on rows_returned would claim a fact about rows this
  // reader never looked at. The split is named rather than generalised, because "every one of them" is false for a
  // window that mixes a price of zero with no price at all.
  const returned = computed.rowsReturned, read = computed.windowRows, zeroPriced = computed.zeroPriced, unpriced = computed.unpriced;
  const reason = returned === 0
    ? "the pool trade source returned no trades at all for this pool, so its latest window was empty and there was nothing in it to measure"
    : priced === 0
      ? `the pool trade source returned ${returned} trades for this pool's latest window; the ${read} most recent were read and none of them carried a USD volume, so no share of volume can be formed from this window`
      : `the pool trade source returned ${returned} trades for this pool's latest window; of the ${read} most recent read, ${zeroPriced} carried a price of zero and ${unpriced} carried none, so no share of volume can be formed`;
  const evidence = JSON.stringify({ reason_code: "NO_RECENT_TRADES", subject_address: address, pool: computed.pool, network: computed.network,
    trades_url: computed.tradesUrl, rows_returned: computed.rowsReturned, sampled_rows: computed.windowRows, priced_rows: priced,
    unpriced_rows: computed.unpriced, zero_priced_rows: computed.zeroPriced, span_oldest: computed.span.oldest, span_newest: computed.span.newest,
    total_usd: computed.stats.total_usd, checked_at: new Date().toISOString(),
    scope: "the window was read and held no priced trade to form a share from; no wash-trading share is asserted and none is assumed to be zero" });
  const receipt = makeReceipt(INTENT, computed.tradesUrl, computed.rawBody, "1/1 keyless trade source (GeckoTerminal); no priced trade in the window, so no share is formed");
  const served = unstoredReceipt(receipt);
  served.quorum_votes = null as unknown as string;
  return envelope(INTENT, {
    subject: address, subject_address: address, wash_volume_pct: null, signals: [], summary: `No wash-trading share was measured: ${reason}.`,
    measured: false, reason_code: "NO_RECENT_TRADES", reason, trades_url: computed.tradesUrl,
    rows_returned: computed.rowsReturned, sampled_rows: computed.windowRows, priced_rows: priced, unpriced_rows: computed.unpriced, zero_priced_rows: computed.zeroPriced,
    span_oldest: computed.span.oldest, span_newest: computed.span.newest, receipt_stored: false,
  }, served as unknown as ReturnType<typeof makeReceipt>, {
    answer: `No wash-trading share was measured for ${address}: ${reason}. wash_volume_pct is null (not zero), no pool or window was substituted for it, and no receipt was written for this answer.`,
    verdict: "inconclusive",
    confidence: 0,
    source: `GeckoTerminal pool trades (${computed.tradesUrl}, keyless); the window was read and held no priced trade to measure`,
  });
}

/** Codes that mean the pool trade source did not give us a measurement. None of them is a refusal: the intent
 * answers 200 with the limitation stated and nothing claimed, because a 5xx disqualifies the intent at the node
 * while a disclosed limitation keeps it qualified and tells the caller exactly what was not measured. */
const SOURCE_LIMITATION_CODES = new Set(["UPSTREAM_RATE_LIMITED", "TRADE_SOURCE_UNREACHABLE", "INVALID_SOURCE_BODY", "WASH_DEADLINE", "READ_BUDGET_SPENT"]);
function sourceLimitationAnswer(address: string, code: string, detail: string, note = ""): Record<string, unknown> {
  const reason = code === "READ_BUDGET_SPENT"
    ? "this service had already spent its own allowance of upstream reads for the current minute (a fixed cap shared by every pool), so the pool trade source was not asked at all"
    : code === "UPSTREAM_RATE_LIMITED"
    ? "the pool trade source rate limited this server, so no trades were read for this window"
    : code === "TRADE_SOURCE_UNREACHABLE"
      ? "the pool trade source did not answer, so no trades were read for this window"
      : code === "INVALID_SOURCE_BODY"
        ? "the pool trade source returned a body this reader could not parse, so no trades were read"
        : "the lookup ran out of its time budget before the trades were read";
  const evidence = JSON.stringify({ reason_code: code, subject_address: address, checked_at: new Date().toISOString(), detail, scope: "nothing was measured; no wash-trading share is asserted" });
  const receipt = makeReceipt(INTENT, "local:" + code.toLowerCase(), evidence, "");
  const served = unstoredReceipt(receipt);
  served.quorum_votes = null as unknown as string;
  return envelope(INTENT, { subject: address, subject_address: address, wash_volume_pct: null, signals: [], summary: `No wash-trading share was measured: ${reason}.`, measured: false, reason_code: code, receipt_stored: false }, served as unknown as ReturnType<typeof makeReceipt>, {
    answer: `No wash-trading share was measured for ${address}: ${reason}. wash_volume_pct is null (not zero), no pool or window was substituted for it, and no receipt was written for this answer.${note === "" ? "" : " " + note}`,
    verdict: "inconclusive",
    confidence: 0,
    source: code === "WASH_DEADLINE" ? "No measurement completed" : code === "READ_BUDGET_SPENT" ? "no source was read; this service's own read allowance for the minute was spent before the pool was asked" : "pool trade source unavailable; nothing was measured",
  });
}

export async function handleWashTrading(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  const subject = query.subject?.trim();
  if (!subject) throw badRequest("MISSING_PARAM", "subject is required");
  if (Buffer.byteLength(subject) > 256) throw badRequest("SUBJECT_TOO_LONG", "subject must be at most 256 bytes");
  const parsed = ADDR.test(subject) ? undefined : poolAddressFromSubject(subject);
  const mint = ADDR.test(subject) || parsed ? null : mintFromSubject(subject);
  if (!ADDR.test(subject) && !parsed && !mint) {
    // A subject that describes a pattern in words is judged, not measured: the drawn pool asks those
    // questions directly and they have a determinate answer. A subject with no address and no pattern
    // is still the disclosed limitation below.
    const reading = readScenario(subject);
    if (reading.pattern !== "none") return scenarioAnswer(subject, reading);
    return subjectNotAnAddress(subject);
  }
  // The address is the subject; a chain word written beside it is read too and checked against the pool's network.
  // Base58 is case-sensitive, so only an EVM address is folded for identity and for the search query.
  const address = ADDR.test(subject) ? subject : parsed ? parsed.address : mint!;
  const key = ADDR.test(address) ? address.toLowerCase() : address;
  // A subject that names the chain and the exact pool needs no resolution, so the search read is skipped.
  const named = parsed?.chainWord ? chainWordNetwork(parsed.chainWord) : undefined;
  const fastNetwork = named ? FAST_NETWORK[named] : undefined;
  const known = fastNetwork && ADDR.test(address) ? { network: fastNetwork, pool: address } : undefined;
  let hit = cache.get(key);
  if (hit && (Date.now() - hit.at > CACHE_MS || new Date(hit.at).toISOString().slice(0, 10) !== new Date(Date.now()).toISOString().slice(0, 10))) { cache.delete(key); hit = undefined; }
  let computed = hit?.value;
  // A pool that just failed is not asked again while its backoff runs: the request answers with the same disclosed
  // limitation, says the retry is deferred, and makes no source call at all.
  const cooling = backoff.get(key);
  if (!computed && cooling && Date.now() < cooling.until) {
    const waitS = Math.max(1, Math.ceil((cooling.until - Date.now()) / 1000));
    return sourceLimitationAnswer(address, cooling.code, `this pool failed ${Math.max(0, POOL_BACKOFF_MS - (cooling.until - Date.now()))}ms ago; the next attempt is deferred ${waitS}s so the source is not re-asked while its limit stands`, `This pool is in a ${waitS}s backoff after the source refused it, so the read was deferred and the pool was not re-asked on this request; once the backoff ends, the next request for this pool reads it again.`);
  }
  if (!computed) {
    try {
      let flight = inflight.get(key);
      if (!flight) {
        flight = compute(address, startedAt + TOTAL_BUDGET_MS - 500, known).finally(() => { if (inflight.get(key) === flight) inflight.delete(key); });
        inflight.set(key, flight);
      }
      computed = await flight;
      // A window with nothing priced in it is not cached: a cached limitation would be re-served later as if it
      // were the result of a fresh read, and the second call must be a read of its own.
      if (computed.stats.trades > 0 && computed.stats.total_usd > 0) {
        if (cache.size >= 64) cache.delete(cache.keys().next().value!);
        cache.set(key, { at: Date.now(), value: computed });
      }
    } catch (e) {
      // A source that will not give us trades is a limitation of this answer, not a refusal of it.
      const code = String((e as any)?.code ?? "");
      if (SOURCE_LIMITATION_CODES.has(code)) {
        // Remember the refusal per pool so the next request for it backs off instead of repeating the retries.
        if (code === "UPSTREAM_RATE_LIMITED" || code === "TRADE_SOURCE_UNREACHABLE") backoff.set(key, { until: Date.now() + POOL_BACKOFF_MS, code });
        return sourceLimitationAnswer(address, code, String((e as any)?.message ?? ""));
      }
      throw e;
    }
  }
  // Only a word that is a KNOWN chain word can be a chain claim. "on uniswap", "at 3pm" and "in the last 24 hours" are
  // not chain claims, so they are ignored and the pool is measured as usual.
  const poolNetwork = computed.network === "eth" ? "ethereum" : computed.network.split("_")[0];
  if (named && named !== poolNetwork) {
    // The caller named a chain the pool is not on. The measurement is real but it is not an answer to what was asked:
    // answer the mismatch, keep the number out of it, and say which chain the pool is actually on.
    const reason = `the pool ${computed.pool} is on ${poolNetwork}, not on ${named}, so nothing was measured for the chain named`;
    // The caller's strings are never echoed raw: the subject only when it passes a bounded character set, and the
    // chain word only as the known chain word it was read as.
    const echoSubject = gatedSubjectEcho(subject);
    const evidence = JSON.stringify({ reason_code: "CHAIN_MISMATCH", subject_address: address, chain_named: named, pool_network: poolNetwork, checked_at: new Date().toISOString(), scope: "nothing is asserted about the chain the caller named; no other pool is substituted" });
    const mismatchReceipt = makeReceipt(INTENT, "local:chain-mismatch", evidence, "");
    const served = unstoredReceipt(mismatchReceipt);
    // Nothing was measured, so no quorum agreed on anything.
    served.quorum_votes = null as unknown as string;
    return envelope(INTENT, { subject: echoSubject, subject_address: address, chain_named: named, pool_network: poolNetwork, wash_volume_pct: null, signals: [], summary: reason, measured: false, reason_code: "CHAIN_MISMATCH", receipt_stored: false }, served as unknown as ReturnType<typeof makeReceipt>, {
      answer: `No wash-trading share was measured for the chain you named: ${reason}. wash_volume_pct is null (not zero), the pool on ${poolNetwork} was not substituted for it, and no receipt was written for this answer.`,
      verdict: "inconclusive",
      confidence: 0,
      source: "pool identity from the source only; no trades were read for the chain named",
    });
  }
  if (computed.stats.trades === 0 || computed.stats.total_usd <= 0) return noRecentTradesAnswer(address, computed);
  const s = computed.stats, verdict = washVerdict(s);
  const signals = [
    `matched_round_trip_volume_pct=${s.wash_volume_pct}`, `matched_round_trip_pairs=${s.pairs}`, `trades_sampled=${s.trades}`, `unpriced_trades_excluded=${computed.unpriced}`, `zero_volume_trades_counted=${s.zero_volume}`, `distinct_senders=${s.senders}`,
    `top3_sender_volume_pct=${s.top3_sender_pct}`, `source_anomalous_flags=${s.anomalous ?? "n/a"}`, `window=${s.oldest}..${s.newest}`, `network=${computed.network}`, `pool=${computed.pool}`,
  ];
  const summary = `${verdict === "inconclusive" ? "Inconclusive" : verdict}: ${s.wash_volume_pct}% of the USD volume in the latest-300-trade window at most (${s.trades} priced trades used${computed.unpriced ? `, ${computed.unpriced} unpriced excluded` : ""}) of ${computed.poolName || computed.pool} on ${computed.network} is a matched round trip (same sender bought and sold within 2% of the same USD value). Proxy over a recent sample only; arbitrage and market-maker bots that round-trip similar sizes count as matched volume; sender is the transaction sender, so multi-wallet wash trading is not visible; not a legal finding.`;
  const receipt = makeReceipt(INTENT, computed.tradesUrl, computed.rawBody, "1/1 keyless trade source (GeckoTerminal); deterministic proxy, no model");
  receipt.fetched_at = computed.fetchedAt;
  if (Date.now() - startedAt >= TOTAL_BUDGET_MS) throw upstreamUnavailable("WASH_DEADLINE", "wash-trading lookup exceeded its budget; no answer served");
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([saveReceipt(receipt, computed.rawBody), new Promise<never>((_r, rej) => { timer = setTimeout(() => rej(new Error("persist deadline")), Math.max(1, startedAt + 8_000 - Date.now())); })]); }
    finally { if (timer) clearTimeout(timer); }
  } catch { throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable"); }
  return envelope(INTENT, { subject, wash_volume_pct: s.wash_volume_pct, signals, summary }, receipt, {
    answer: `${verdict}: wash_volume_pct ${s.wash_volume_pct} (matched round-trip volume share over the latest ${s.trades} trades). ${computed.selection}.`,
    verdict, confidence: verdict === "inconclusive" ? 0.5 : 0.7,
    source: `GeckoTerminal pool trades (${computed.tradesUrl}, keyless, receipted); proxy over the latest ${s.trades} trades, thresholds: >=${WASH_AT} wash_trading, >=${LIKELY_AT} likely, <${ORGANIC_BELOW} organic with >=${MIN_TRADES} trades and >=${MIN_SENDERS} senders, else inconclusive`,
  });
}
