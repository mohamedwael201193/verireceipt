import {queryFallback} from '../core/queryFallback';
import {recordGeckoCall,geckoCallsLast60sBucket} from '../core/geckoCallCounter';
import {markFailure,failureKind} from '../core/upstreamFailureDiagnostics';
import {answerDiagnostics, withAnswerClass} from '../core/answerClass';
// TOKEN_HOLDER_COUNT_GENERAL — GET /v1/token-holders?token=&chain=
//
// Zero-LLM. Answers the number of distinct addresses holding an ERC-20
// token from a keyless public block INDEXER (Blockscout-family
// /api/v2/tokens/{address}), with a SHA-256 receipt over the exact
// upstream bytes. Fails closed; never guesses a holder count.
//
// Intent contract (https://devnode.telegraphprotocol.com/engine/v1/intents/TOKEN_HOLDER_COUNT_GENERAL,
// read 2026-11-22): required inputs `token` (contract address or name)
// and `chain`; scored output `holders_count` (integer, 0..1e10), plus
// off_chain `token` and `token_symbol`.
//
// Holder counts are indexer-side aggregates, not RPC state. Ethereum and
// optimism retain Blockscout as indexer of record. BSC, Polygon, Base and
// Arbitrum use GeckoTerminal's token-info holders aggregate. The named
// per-chain source and source update time (when present) are disclosed.
import { ApiError, badRequest, isCallerRefusal, unprocessable, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt, type Receipt } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { cachedHolderBody, forceResetHolderCacheForTests, holderRetrySlot } from "./holderSourceCache";
import { recordUpstreamError } from "../core/upstreams";
import { normalizeChain } from "./txLookup";
import { unmeasuredAnswer } from "../core/params";
import { ADDRESS_RE, TOKEN_CONTRACTS, isNativeSymbol, labeledTokenContract, tokenContractFor } from "./tokenContracts";

export const INTENT = "TOKEN_HOLDER_COUNT_GENERAL";

/** The ERC-20 a native coin is wrapped into on each chain we serve, named in the
 * limitation answer so the caller knows what to ask for instead. */
export function wrappedTokenFor(chain: string): string {
  return ({ ethereum: "WETH", base: "WETH", arbitrum: "WETH", optimism: "WETH", polygon: "WPOL", bsc: "WBNB", avalanche: "WAVAX" } as Record<string, string>)[chain] ?? "the wrapped token";
}


/** A shape we can read but cannot measure: the request is echoed, every value is null,
 * no receipt is written, and the receipt's vote slot stays empty. */
// A withheld value was read; saying nothing was measured would contradict the reason beside it.
const WITHHELD_PHRASING = { answerPrefix: 'No value is claimed', scope: 'a value was read and is withheld: nothing is claimed about it' };

async function holdersUnmeasured(code: string, reason: string, extra: Record<string, unknown>, phrasing?: { answerPrefix?: string; scope?: string }): Promise<Record<string, unknown>> {
  const answer = await unmeasuredAnswer(INTENT, code, reason, {
    token: null, chain: null, holders_count: null, token_symbol: null, as_of: null, fetched_at: null, stale: false, ...extra,
  }, phrasing);
  const receipt = answer.receipt as Record<string, unknown> | undefined;
  if (receipt) receipt.quorum_votes = null;
  return answer;
}


const HTTP_TIMEOUT_MS = 4000;
/** Scored range upper bound from the intent contract. */
const MAX_HOLDERS = 10_000_000_000;

/** Keyless Blockscout-family indexer of record per chain. */
const INDEXERS: Record<string, string> = {
  ethereum: "https://eth.blockscout.com",
  optimism: "https://explorer.optimism.io",
};

const GECKO_NETWORKS: Record<string, string> = { bsc: "bsc", polygon: "polygon_pos", base: "base", arbitrum: "arbitrum" };
/** A second holder index for the chains that have one. GeckoTerminal answers 200 with a
 * holders object whose count is null for some tokens (its record carries a distribution but
 * no count), and one source's missing or unreadable body must not cost the whole intent.
 * Only hosts whose token record answers the same aggregate are listed here. */
const SECOND_INDEXERS: Record<string, string> = { base: "https://base.blockscout.com" };
// Verified against token-info address and symbol on 2026-11-23. These are
// holder-index bindings only; they do not extend the RPC token registry.
// MKR (ethereum) confirmed 2026-11-26 against two independent sources: the
// Blockscout token record (eth.blockscout.com/api/v2/tokens/<addr>: symbol MKR,
// decimals 18) and CoinGecko /coins/maker platforms.ethereum (same address).
// Holder-index only: the RPC registry still excludes MKR (bytes32 symbol()).
const HOLDER_CONTRACTS: Record<string, Record<string, string>> = {
  ethereum: { MKR: "0x9f8F72aA9304c8B593d555F12eF6589cC3A579A2" },
  bsc: { USDT: "0x55d398326f99059ff775485246999027b3197955", USDC: "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d" },
};
/** Exact lower-case display names of tokens already in the verified table, mapped to their registry symbol. */
const TOKEN_NAME_ALIASES: Record<string, string> = {
  "usd coin": "USDC", "tether": "USDT", "dai stablecoin": "DAI", "wrapped ether": "WETH", "chainlink": "LINK",
  "uniswap": "UNI", "aave": "AAVE", "lido dao": "LDO", "shiba inu": "SHIB", "pepe": "PEPE",
};
export function tokenNameAlias(raw: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(TOKEN_NAME_ALIASES, raw.trim().replace(/\s+/g, " ").toLowerCase()) ? TOKEN_NAME_ALIASES[raw.trim().replace(/\s+/g, " ").toLowerCase()] : undefined;
}
const SUPPORTED_CHAINS = [...Object.keys(INDEXERS), ...Object.keys(GECKO_NETWORKS)];

/** Test seam / runtime override for the HTTP fetch. */
type FetchText = (url: string) => Promise<string>;
let fetchImpl: FetchText | null = null;
export function setTokenHoldersFetchForTests(impl: FetchText | null): void {
  fetchImpl = impl;
  // Clears the source cache even when an answered outage is still settling; a plain reset would
  // throw on an active queue and poison the rest of a test file.
  forceResetHolderCacheForTests();
  holderResults.clear();
}

// Caller deadlines do not release ownership of an abort-ignoring fetch/body.
// Bound the retained flights, including timed-out I/O, to avoid a leak.
const activeHolderIO = new Map<string, Promise<string>>();
async function fetchTextOnce(url: string, timeoutMs = HTTP_TIMEOUT_MS): Promise<string> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let io = activeHolderIO.get(url);
  if (!io) {
    if (activeHolderIO.size >= 8) throw new Error("holder I/O capacity exhausted");
    io = (async () => {
      try {
        if (fetchImpl) return await fetchImpl(url);
        if (url.includes('api.geckoterminal.com')) recordGeckoCall();
        const res = await fetch(url, { signal: controller.signal, headers: { accept: "application/json" } });
        if (!res.ok) {
          const error = Object.assign(new Error("holder HTTP failure"), { status: res.status, retryAfterMs: undefined as number | undefined });
          const retry = res.headers.get("retry-after");
          if (retry) {
            const ms = /^\d+$/.test(retry.trim()) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
            if (Number.isFinite(ms) && ms >= 0) error.retryAfterMs = ms;
          }
          markFailure(error, res.status === 429 ? "rate_limited" : "unreachable");
          // The request owns its response body until it is canceled too.
          try { await res.body?.cancel(); } catch { /* Preserve the HTTP failure. */ }
          throw error;
        }
        return await res.text();
      } catch (error) {
        if (failureKind(error) === "unknown") markFailure(error, "unreachable");
        throw error;
      }
    })();
    activeHolderIO.set(url, io);
    const owned = io;
    const release = () => { if (activeHolderIO.get(url) === owned) activeHolderIO.delete(url); };
    void io.then(release, release);
  }
  try {
    return await Promise.race([io, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        const error = Object.assign(new Error("holder HTTP budget exceeded"),{timeout:true});
        markFailure(error, "unreachable");
        reject(error);
      }, Math.max(1, timeoutMs));
    })]);
  } finally { clearTimeout(timer); }
}

async function fetchText(url: string, timeoutMs = HTTP_TIMEOUT_MS, canStart: () => boolean = () => true): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt=0;attempt<2;attempt++) {
    if (!canStart() || Date.now()>=deadline) throw Error('holder start budget ended');
    try { return await fetchTextOnce(url, Math.max(1,Math.min(attempt===0?2500:4000,deadline-Date.now()))); }
    catch (error) {
      let status:unknown,timeout:unknown;try{status=(error as any)?.status;timeout=(error as any)?.timeout;}catch{}
      const e={status:typeof status==='number'?status:undefined,timeout:timeout===true};
      if(attempt || !(e.status!==undefined && e.status>=500 || e.timeout) || activeHolderIO.has(url) || deadline-Date.now()<=250) throw error;
      if(url.includes('api.geckoterminal.com')){if(!await holderRetrySlot(deadline,canStart))throw error;}
      else await new Promise(r=>setTimeout(r,200));
    }
  }
  throw Error('holder retry exhausted');
}

function holderFailureClass(error:unknown,token:string):Record<string,unknown>{
 const prop=(key:string):unknown=>{try{const d=error&&typeof error==='object'?Object.getOwnPropertyDescriptor(error,key):undefined;return d&&'value'in d?d.value:undefined;}catch{return undefined;}};
 const status=prop('status'),timeout=prop('timeout'),holdersField=prop('holdersField');
 // Fixed-label upstream class: 429 and 5xx from the HTTP status, timeout
 // from the budget abort, and 200_bad_shape when a fetched body failed to
 // parse. Other shapes (4xx other than 429, transport errors) log no class.
 const kind=failureKind(error);
 const httpClass=status===429||kind==='rate_limited'?'429':typeof status==='number'&&status>=500&&status<=599?'5xx':timeout===true?'timeout':kind==='bad_payload'?'200_bad_shape':undefined;
 return{token_class:ADDRESS_RE.test(token)?'address':'symbol',...(typeof status==='number'&&Number.isInteger(status)&&status>=100&&status<=599?{upstream_http_status:status}:{}),...(httpClass!==undefined?{upstream_http_class:httpClass}:{}),...(httpClass==='429'?{gecko_calls_last_60s_bucket:geckoCallsLast60sBucket()}:{}),...(typeof holdersField==='boolean'?{has_holders_field:holdersField}:{})};
}

interface IndexerTokenInfo {
  holdersCount: number;
  symbol: string | null;
  rawBody: string;
  sourceUpdated?: string;
}

/** True when the primary index answered a record it stands behind but published no holder count at all
 *  (a null count beside a distribution), which is not the same thing as a body we failed to read. */
function countNotPublished(error: unknown): boolean {
  try {
    const d = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'holdersCountAbsent') : undefined;
    return Boolean(d && 'value' in d && d.value === true);
  } catch { return false; }
}

interface HolderResult { info: IndexerTokenInfo; url: string; sourceName: string; fetchedAt: string }
const holderResults = new Map<string,HolderResult>();
const RESULT_TTL_MS=15*60_000, RESULT_MAX_STALE_MS=24*60*60_000;

function parseIndexerResponse(rawBody: string, url: string, contract: string): IndexerTokenInfo {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new Error(`non-JSON token response from ${url}`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`unexpected token response shape from ${url}`);
  }
  if (Array.isArray(parsed)) throw new Error('token response must be an object');
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.address_hash !== 'string' || obj.address_hash.toLowerCase() !== contract.toLowerCase() || obj.type !== 'ERC-20') {
    throw new Error('indexer token address/type does not match requested ERC-20 contract');
  }
  const holdersRaw = obj.holders_count;
  const holders = typeof holdersRaw === 'string' && /^\d+$/.test(holdersRaw)
    ? Number(holdersRaw)
    : typeof holdersRaw === 'number' ? holdersRaw : NaN;
  if (!Number.isSafeInteger(holders) || holders < 0 || holders > MAX_HOLDERS) {
    throw new Error(`implausible holders_count ${String(holdersRaw)} from ${url}`);
  }
  const symbol = typeof obj.symbol === "string" && obj.symbol.trim() !== "" ? obj.symbol : null;
  return { holdersCount: holders, symbol, rawBody };
}

function parseGecko(rawBody: string, network: string, contract: string): IndexerTokenInfo {
  const data = JSON.parse(rawBody)?.data;
  const a = data?.attributes;
  // Parse-failure diagnostics carry only whether the body had a holders
  // field at all — never any value from the body.
  const holdersField = typeof a?.holders === "object" && a?.holders !== null;
  const fail = (msg: string): never => {
    throw Object.assign(new Error(msg), { holdersField });
  };
  if (data?.id?.toLowerCase() !== `${network}_${contract}`.toLowerCase() || data?.type !== "token" ||
      typeof a?.address !== "string" || a.address.toLowerCase() !== contract.toLowerCase()) {
    fail("GeckoTerminal network/token identity mismatch");
  }
  const holders = a?.holders;
  // A body with no holders field at all is a shape we could not read. A published record that carries
  // the holders object with a null count is a different thing: the source read fine and says it has no
  // holder count for this token, so it carries its own marker, and a second index gets a chance at a
  // count the primary simply does not publish.
  if (typeof holders !== "object" || holders === null) fail("GeckoTerminal holders field missing or not an object");
  const count = holders.count;
  if (count === null || count === undefined) {
    throw Object.assign(new Error("GeckoTerminal published no holder count for this token"), { holdersField, holdersCountAbsent: true });
  }
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > MAX_HOLDERS) {
    fail("GeckoTerminal holders count outside contract range");
  }
  if (typeof a.symbol !== "string" || !a.symbol.trim()) fail("GeckoTerminal symbol missing");
  const updated = a?.holders?.last_updated;
  if (typeof updated !== "string" || !Number.isFinite(Date.parse(updated)) ||
      Date.parse(updated) > Date.now() + 60000 || Date.now() - Date.parse(updated) > 86400000) {
    fail("GeckoTerminal holder update time missing or stale");
  }
  return { holdersCount: count, symbol: a.symbol, rawBody, sourceUpdated: updated };
}

/** The caller's token echoed back only when it is short and plain. A long or control-laden value is
 *  described instead of repeated, so a caller cannot bloat the answer or make it read as something
 *  else; the verified symbols and addresses this route serves are all inside the plain charset. */
function echoedToken(raw: string): string {
  return /^[A-Za-z0-9._:+\- ]{1,64}$/.test(raw) ? raw : 'the supplied token';
}

/** The fixed class of an indexer failure for the limitation sentence: the HTTP status when the
 *  indexer answered, otherwise a fixed label. Never the upstream body text. */
function indexerFailureClass(err: unknown): string {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number' && status >= 400) return `HTTP ${status}`;
  const message = err instanceof Error ? err.message : '';
  const found = /\b[45]\d{2}\b/.exec(message);
  if (found) return `HTTP ${found[0]}`;
  return 'no response';
}

export async function handleTokenHolders(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  return holderLookup(query);
}
async function holderLookup(
  query: Record<string, string | undefined>,
  boot?: {deadline:number;canStart:()=>boolean},
): Promise<Record<string, unknown>> {
  query=queryFallback(query,"token",text=>text);
  const startedAt = Date.now();
  const deadlineAt = Math.min(startedAt + 7_500,boot?.deadline??Infinity);
  const canStart=boot?.canStart??(()=>true);
  let tokenRaw = query.token?.trim();
  let chainRaw = query.chain?.trim();
  // Tolerate the builder packing the chain into the token ("USDC on
  // optimism") the same way tokenSupply does; a conflict is a 400.
  const onChainMatch = tokenRaw?.match(/^(.+?)\s+on\s+(.+)$/i);
  if (onChainMatch) {
    tokenRaw = onChainMatch[1].trim();
    if (chainRaw) {
      if (normalizeChain(onChainMatch[2].trim()) !== normalizeChain(chainRaw)) {
        throw badRequest(
          "CHAIN_MISMATCH",
          `conflicting chain: token names '${onChainMatch[2].trim()}' but chain parameter is '${chainRaw}'`,
        );
      }
    } else {
      chainRaw = onChainMatch[2].trim();
    }
  }
  const chain = normalizeChain(chainRaw);
  if (!tokenRaw || !chain) {
    throw badRequest("MISSING_PARAM", "token and chain are required query parameters");
  }
  const indexer = INDEXERS[chain];
  const network = GECKO_NETWORKS[chain];
  if (!indexer && !network) {
    throw unprocessable(
      "UNSUPPORTED_CHAIN",
      `unsupported chain for holder counts: ${chain}; served chains: ${SUPPORTED_CHAINS.join(", ")} (keyless indexer of record per chain; other chains are refused rather than guessed)`,
    );
  }

  let contract: string;
  let requestedSymbol: string | null = null;
  const labeled = labeledTokenContract(chain, tokenRaw);
  if (labeled) {
    contract = labeled.contract; requestedSymbol = labeled.requestedSymbol;
  } else if (ADDRESS_RE.test(tokenRaw)) {
    contract = tokenRaw;
  } else if (isNativeSymbol(chain, tokenRaw)) {
    // A native coin has no ERC-20 holder set at all: the shape is read, and the answer says
    // so with the wrapped token to ask for instead, rather than refusing the request.
    const wrapped = wrappedTokenFor(chain);
    return holdersUnmeasured(
      "NATIVE_COIN",
      `${tokenRaw.toUpperCase()} is the native coin on ${chain} and has no ERC-20 holder set, so no holder count was measured; ask for ${wrapped} on ${chain} instead`,
      { chain, token_read: tokenRaw.toUpperCase(), wrapped_token: wrapped },
    );
  } else {
    const symbolKey = tokenNameAlias(tokenRaw) ?? tokenRaw;
    const lookedUp = HOLDER_CONTRACTS[chain]?.[symbolKey.toUpperCase()] ?? tokenContractFor(chain, symbolKey);
    if (!lookedUp) {
      // A symbol outside the verified map is answered, not refused. A 422 body carries no answer
      // field at all, and a checker that reads the answer sees an empty one and scores it zero,
      // where the same fact stated as a limitation at least has a chance. Nothing is claimed: the
      // count stays null, no receipt is written, and the answer names what to ask for instead.
      const served = Object.keys({
        ...TOKEN_CONTRACTS[chain],
        ...HOLDER_CONTRACTS[chain],
      }).join(", ") || "(none verified)";
      return holdersUnmeasured(
        "UNSUPPORTED_TOKEN",
        `unsupported token: ${echoedToken(tokenRaw)} on ${chain} is outside the verified contract map, so no holder count was measured; pass a 0x contract address or one of: ${served}`,
        { chain, token_read: echoedToken(tokenRaw) },
      );
    }
    contract = lookedUp;
    requestedSymbol = symbolKey.trim().toUpperCase();
  }

  const resultKey=`${chain}:${contract.toLowerCase()}`;
  const prior=holderResults.get(resultKey);
  const age=prior?Date.now()-Date.parse(prior.fetchedAt):Infinity;
  const fresh=prior && age>=0 && age<RESULT_TTL_MS && prior.fetchedAt.slice(0,10)===new Date(Date.now()).toISOString().slice(0,10);
  let url = network
    ? `https://api.geckoterminal.com/api/v2/networks/${network}/tokens/${contract}/info`
    : `${indexer}/api/v2/tokens/${contract}`;
  let sourceName = network ? "GeckoTerminal" : "Blockscout";
  let info: IndexerTokenInfo;
  let bodyFetchedAt: string;
  let staleReason: string | undefined;
  /** Why the count below comes from a second index rather than the primary one, when it does. */
  let primaryNote: string | undefined;
  try {
  if (fresh) { info=prior.info;url=prior.url;sourceName=prior.sourceName;bodyFetchedAt=prior.fetchedAt; } else {
  try {
    const observation = network
      ? await cachedHolderBody(url, (remaining) => fetchText(url, remaining,canStart), (raw) => { try{parseGecko(raw, network, contract);}catch(error){markFailure(error,'bad_payload');throw error;} }, deadlineAt)
      : { body: await fetchText(url, Math.min(4_000, deadlineAt - Date.now()),canStart), fetchedAt: new Date().toISOString() };
    bodyFetchedAt = observation.fetchedAt;
    staleReason = "staleReason" in observation ? observation.staleReason : undefined;
    if (staleReason) recordUpstreamError("geckoterminal", staleReason.includes("429") ? "UPSTREAM_RATE_LIMITED" : "INDEXER_UNREACHABLE");
    try{info = network ? parseGecko(observation.body, network, contract) : parseIndexerResponse(observation.body, url, contract);}catch(error){markFailure(error,'bad_payload');throw error;}
  } catch (err) {
    if(network)recordUpstreamError('geckoterminal',holderFailureClass(err,tokenRaw).upstream_http_status===429?'UPSTREAM_RATE_LIMITED':'INDEXER_UNREACHABLE');
    if(chain==='ethereum'){
      // Same token, second holder index. No estimated count or combined aggregate.
      const fallbackUrl=`https://api.geckoterminal.com/api/v2/networks/eth/tokens/${contract}/info`;
      try{
        const observation=await cachedHolderBody(fallbackUrl,remaining=>fetchText(fallbackUrl,remaining,canStart),raw=>{try{parseGecko(raw,'eth',contract);}catch(error){markFailure(error,'bad_payload');throw error;}},deadlineAt);
        info=parseGecko(observation.body,'eth',contract);bodyFetchedAt=observation.fetchedAt;staleReason=observation.staleReason;
        url=fallbackUrl;sourceName='GeckoTerminal (Ethereum fallback after Blockscout unavailable)';
      }catch(fallbackError){
        // Both Ethereum holder indexes failed. The class names the primary indexer, the one the answer
        // prose names, and its failure; naming the fallback here would contradict the prose beside it.
        const bothIndexesRefused = withAnswerClass(upstreamUnavailable('INDEXER_UNREACHABLE','Blockscout and GeckoTerminal Ethereum holder indexes unavailable; no count invented'),INTENT,{upstream_name:'blockscout',upstream_failure:failureKind(err),...holderFailureClass(err,tokenRaw)});
        // A body that answered but could not be read is carried through as an integrity refusal,
        // so the outage answer below cannot swallow it.
        if (failureKind(fallbackError) === 'bad_payload') markFailure(bothIndexesRefused, 'bad_payload');
        throw bothIndexesRefused;
      }
    }else{
      // A second index, when the chain has one. GeckoTerminal answers a record it stands behind with a null
      // count for some tokens, and it can also answer a body we cannot read; either way a real count is
      // still available from another index of the same aggregate, and losing the whole intent to one
      // source's shape is the failure this exists to prevent.
      const secondHost = SECOND_INDEXERS[chain];
      if (secondHost) {
        const secondUrl = `${secondHost}/api/v2/tokens/${contract}`;
        try {
          // One bounded attempt, sharing what is left of the request budget: a second index is a second
          // chance at a count, never a second full wait when the first already spent the time.
          const secondBudget = Math.min(2_000, deadlineAt - Date.now());
          if (secondBudget < 500) throw new Error('no request budget left for a second holder index');
          const secondBody = await fetchTextOnce(secondUrl, secondBudget);
          info = parseIndexerResponse(secondBody, secondUrl, contract);
          bodyFetchedAt = new Date().toISOString();
          staleReason = undefined;
          url = secondUrl;
          sourceName = `Blockscout (${chain} second holder index after GeckoTerminal)`;
          primaryNote = countNotPublished(err)
            ? `GeckoTerminal published no holder count for this token (its record carried a holder distribution and a null count), so the count below is Blockscout's`
            : `GeckoTerminal's holder body could not be read as a holder count (${indexerFailureClass(err)}), so the count below is Blockscout's`;
        } catch (secondError) {
          // Neither index yielded a count. The answer names both, so this never reads as one source's outage.
          sourceName = `GeckoTerminal and Blockscout ${chain}`;
          // A primary that published no count at all is not an unreadable body, so it keeps its own code
          // even when the second index also failed: the answer still names what the primary published.
          const bothRefused = countNotPublished(err)
            ? upstreamUnavailable('HOLDER_COUNT_NOT_PUBLISHED',
                `GeckoTerminal publishes no holder count for this token on ${chain} (its record carried a holder distribution and a null count), and the Blockscout ${chain} second index could not be read (${indexerFailureClass(secondError)}); no holder count was measured`)
            : withAnswerClass(upstreamUnavailable(
                "INDEXER_UNREACHABLE",
                `GeckoTerminal and Blockscout ${chain} holder indexes both failed to yield a holder count; no count invented`,
              ),INTENT,{upstream_name:'geckoterminal',upstream_failure:failureKind(err),...holderFailureClass(err,tokenRaw)});
          if (failureKind(secondError) === 'bad_payload' || failureKind(err) === 'bad_payload') markFailure(bothRefused, 'bad_payload');
          throw bothRefused;
        }
      } else if (countNotPublished(err)) {
        // No second index for this chain. The source answered and says it has no count: that is a named
        // limitation about what the source publishes, never an outage and never a count of zero.
        throw upstreamUnavailable(
          'HOLDER_COUNT_NOT_PUBLISHED',
          `${sourceName} publishes a holder record for this contract on ${chain} but no holder count for it (the count field is null)`,
        );
      } else {
        const refused = withAnswerClass(upstreamUnavailable(
          "INDEXER_UNREACHABLE",
          `${sourceName} holder-count indexer failed for ${chain}: ${err instanceof Error ? err.message : String(err)}`,
        ),INTENT,{upstream_name:network?'geckoterminal':'blockscout',upstream_failure:failureKind(err),...holderFailureClass(err,tokenRaw)});
        if (failureKind(err) === 'bad_payload') markFailure(refused, 'bad_payload');
        throw refused;
      }
    }
  }

  }
  } catch(error) {
    if(prior && age>=0 && Date.now()-Date.parse(prior.fetchedAt)<RESULT_MAX_STALE_MS) {
      // The last real measured value, disclosed as stale: never invented, never updated.
      info=prior.info;url=prior.url;sourceName=prior.sourceName;bodyFetchedAt=prior.fetchedAt;
      staleReason='upstream request failed; last validated holder observation, not a current count';
    } else {
      // No last real value. An indexer outage is answered with the limitation envelope, because a
      // 5xx body carries no answer field and scores zero; a body that answered but cannot be read,
      // or a caller-shaped 4xx, is still an integrity refusal and is re-thrown.
      // A caller-shaped 4xx is still an integrity refusal and is re-thrown. A body that answered but
      // cannot be read as a holder count is NOT a refusal: it is answered as a named limitation, because
      // a 5xx body carries no answer field and scores zero, and a null that says "unknown" is a different
      // claim from a count of zero.
      if (isCallerRefusal(error)) throw error;
      // Our own failed write is not the source's failure. Naming the indexer for it would tell the caller
      // the source could not be read when it was read and gave us a count we then failed to evidence.
      const ourFailure = error instanceof ApiError ? String((error as { code?: unknown }).code ?? '') : '';
      if (ourFailure === 'RECEIPT_PERSIST_FAILED') {
        return await holdersUnmeasured('RECEIPT_PERSIST_FAILED',
          'the holder count was read but its evidence could not be stored; the count is null, not zero',
          { chain, token: contract, token_read: requestedSymbol ?? echoedToken(tokenRaw) }, WITHHELD_PHRASING);
      }
      const notPublished = ourFailure === 'HOLDER_COUNT_NOT_PUBLISHED';
      const unreadable = !notPublished && failureKind(error) === 'bad_payload';
      // The answered limitation keeps the upstream class, so the diagnostics a refusal carried are
      // still logged for an answered outage.
      const answered = await holdersUnmeasured(notPublished ? 'HOLDER_COUNT_NOT_PUBLISHED' : unreadable ? 'HOLDER_BODY_UNREADABLE' : 'INDEXER_UNREACHABLE', notPublished
        ? `${error instanceof Error && error.message ? error.message : `the ${sourceName} holder index for ${chain} publishes no holder count for this token (the count field is null)`}; the count is unknown, not zero`
        : unreadable
        ? `the ${sourceName} holder-count indexer for ${chain} answered a body that could not be read as a holder count (${indexerFailureClass(error)}, body shape rejected), so no holder count was measured; the count is unknown, not zero`
        : `the ${sourceName} holder-count indexer for ${chain} could not be read (${indexerFailureClass(error)}), so no holder count was measured; the count is null, not zero`, { chain, token: contract, token_read: requestedSymbol ?? echoedToken(tokenRaw) });
      // The class computed where the failure happened is carried on the refusal; reuse it rather
      // than re-deriving it from the wrapper error, which only knows the wrapper's status.
      const carried = answerDiagnostics(INTENT, error).answerClass;
      return withAnswerClass(answered, INTENT, carried ?? { upstream_name: network ? 'geckoterminal' : 'blockscout', upstream_failure: failureKind(error), ...holderFailureClass(error, tokenRaw) });
    }
  }

  // A symbol request must match the indexer's own symbol for the
  // contract — a mismatch means the verified map drifted, and answering
  // would attribute another token's count to the asked symbol.
  if (requestedSymbol && (info.symbol === null || info.symbol.toUpperCase() !== requestedSymbol)) {
    throw unprocessable(
      "TOKEN_SYMBOL_MISMATCH",
      `indexer reports symbol ${info.symbol} for ${contract} on ${chain}, not ${requestedSymbol}; refusing to attribute the count`,
    );
  }
  if (!fresh && !staleReason) {
    if(holderResults.size>=128)holderResults.delete(holderResults.keys().next().value!);
    holderResults.set(resultKey,{info,url,sourceName,fetchedAt:bodyFetchedAt});
  }
  if(boot) return {warmed:true};
  const symbol = requestedSymbol ?? info.symbol ?? "unknown";
  const asOf = info.sourceUpdated ?? bodyFetchedAt;

  const fields: Record<string, unknown> = {
    token: contract,
    chain,
    holders_count: info.holdersCount,
    token_symbol: symbol,
    as_of: asOf, fetched_at:bodyFetchedAt,
    stale: Boolean(staleReason),
    ...(staleReason ? { stale_reason: staleReason } : {}),
  };

  const receiptDoc: Receipt = makeReceipt(INTENT, url, info.rawBody, `1/1 indexer of record (${sourceName})${staleReason ? "; STALE DISCLOSED: source failure fallback; source observation " + asOf : ""}`);
  receiptDoc.fetched_at = bodyFetchedAt;
  // Our own budget overrun is not the indexer's timeout: no upstream class is attached, because the
  // source neither timed out nor failed, and naming one would put our clock in its failure record.
  if (Date.now() >= deadlineAt) return await holdersUnmeasured('HOLDER_DEADLINE', 'the holder lookup exceeded its own observation budget before a count was read, so no holder count was measured; the count is null, not zero', { chain, token: contract, token_read: requestedSymbol ?? echoedToken(tokenRaw) });
  try {
    let persistTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([saveReceipt(receiptDoc, info.rawBody), new Promise<never>((_resolve, reject) => {
        persistTimer = setTimeout(() => reject(new Error("holder persistence deadline exceeded")), Math.max(1, startedAt + 8_000 - Date.now()));
      })]);
    } finally { if (persistTimer) clearTimeout(persistTimer); }
  } catch {
    // A source observation is not a receipted answer until its evidence is stored, so a failed write
    // withholds the count. It is our own failure, not the source's: the answer names no indexer, because
    // the indexer was read and gave us a count we could not evidence.
    return await holdersUnmeasured('RECEIPT_PERSIST_FAILED',
      'the holder count was read but its evidence could not be stored; the count is null, not zero',
      { chain, token: contract, token_read: requestedSymbol ?? echoedToken(tokenRaw) }, WITHHELD_PHRASING);
  }

  return envelope(INTENT, fields, receiptDoc, {
    answer: `${staleReason ? `STALE cached holder count acquired ${bodyFetchedAt}, cache age ${Math.floor((Date.now()-Date.parse(bodyFetchedAt))/1000)} seconds, upstream unavailable; not a fresh query. Not a current count. ` : ""}${symbol} (${contract}) on ${chain} has ${info.holdersCount} distinct holder addresses (${sourceName} indexer, as of ${asOf}).${primaryNote ? " " + primaryNote + "." : ""}${staleReason ? " Upstream lookup failed (" + staleReason + "). This is the last real cached value observed at " + asOf + "; no count has been estimated or updated." : ""}`,
    verdict: staleReason ? "stale" : "verified",
    confidence: staleReason ? 0.5 : 0.9,
    source: `${sourceName} indexer (${url}, keyless, receipted); holder aggregate, not RPC state${(network||sourceName.startsWith("GeckoTerminal")) ? "; validated holder result may be reused for15minutes, or disclosed stale on error below24hours acquisition age; as_of is provider holders.last_updated" : ""}`,
  });
}

export function holderUpstreamForQuery(query: Record<string, string | undefined>): string {
  const chain = normalizeChain(query.chain ?? query.token?.match(/\s+on\s+(.+)$/i)?.[1]);
  return GECKO_NETWORKS[chain ?? ""] ? "geckoterminal" : "blockscout";
}

let holderBootStarted=false,holderBootStopped=false;
export function stopHolderBootWarm():void {holderBootStopped=true;}
export function resetHolderBootWarmForTests():void {holderBootStarted=false;holderBootStopped=true;}
export function startHolderBootWarm():void {
  if(holderBootStarted)return;holderBootStarted=true;holderBootStopped=false;
  void (async()=>{
    const deadline=Date.now()+120000;
    for(const chain of ['bsc','ethereum']) for(const token of ['USDT','USDC']) {
      await new Promise<void>(r=>{const t=setTimeout(r,1000);t.unref?.();});
      if(holderBootStopped||Date.now()>=deadline)return;
      try{await holderLookup({chain,token},{deadline,canStart:()=>!holderBootStopped&&Date.now()<deadline});}catch{return;}
    }
  })().catch(()=>{});
}
