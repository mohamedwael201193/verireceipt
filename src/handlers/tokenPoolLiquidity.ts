// Token-side DEX pool liquidity for TVL_LOOKUP_GENERAL calls that name a token contract and a chain
// ("the token at contract 0x... on base, how deep is its own trading liquidity in DEX pools").
// One GeckoTerminal read per token and network, shared by the cache and in-flight coalescing.
// No second source. The value is as of fetch time; the upstream exposes no observation timestamp.
import { PublicBodyCache, StartBudget, readPublicBody, publicSourceFailure, publicSourceStatus, retryAfterBucket, limitScope } from '../core/publicSource';
import { envelope, makeReceipt, unstoredReceipt } from '../core/receipt';
import { saveReceipt } from '../core/storage';
import { unprocessable, upstreamUnavailable } from '../core/errors';
import { recordGeckoCall, logGecko429 } from '../core/geckoCallCounter';
import { withGeckoRetry } from '../core/geckoRetry';
import { recordUpstreamError } from '../core/upstreams';

const INTENT = 'TVL_LOOKUP_GENERAL';
const ACCEPT = 'application/json;version=20230302';
const CACHE_TTL_MS = 600_000;
const READ_TIMEOUT_MS = 3500;
const READ_DEADLINE_MS = 3600;
const BACKOFF_SHORT_MS = 60_000;
const BACKOFF_LONG_MS = 300_000;
export const TOKEN_LIQUIDITY_SENTENCE =
  "token-side DEX pool liquidity summed across all of the token's DEX pools as reported by GeckoTerminal, not the total of both sides of a pair and not a protocol total value locked";
export const TVL_USD_SCOPE = 'token_pool_liquidity';
const NOT_TVL_SENTENCE = 'This is token-side DEX pool liquidity, not a protocol total value locked (TVL).';
/** Words that may surround the address in a liquidity question. Any other word could be a protocol name. */
const FILLER = new Set(`a an the for of on in at to is are its it own this that these those token tokens contract address addr coin asset
 how what whats which deep depth much big large liquidity liquid trading trade dex dexes pool pools usd dollar dollars give show tell me
 current currently total tvl value locked amount also and or with from by as be do does i please eg e g chain network mainnet l2 market
 markets onchain on-chain check find get report lookup one smart s have has can could you your want would like need know look up see about got hold holds there any some just really actually deployed tell much many`.split(/\s+/).filter(Boolean));

/** Chain names accepted in the query, mapped to a canonical chain label and the GeckoTerminal network id. */
const CHAIN_WORDS: Record<string, string> = {
  base: 'base', ethereum: 'ethereum', mainnet: 'ethereum', eth: 'ethereum', arbitrum: 'arbitrum', optimism: 'optimism',
  polygon: 'polygon', bsc: 'bsc', bnb: 'bsc', binance: 'bsc', avalanche: 'avalanche',
  avax: 'avalanche', arb: 'arbitrum', op: 'optimism', matic: 'polygon',
};
const NETWORKS: Record<string, string> = {
  base: 'base', ethereum: 'eth', arbitrum: 'arbitrum', optimism: 'optimism', polygon: 'polygon_pos', bsc: 'bsc', avalanche: 'avax',
};

export interface TokenLiquidityRequest { address: string; chain: string; network: string }

/** Exactly one EVM address and exactly one supported chain, else null (the caller keeps its old behaviour). */
export function tokenLiquidityRequest(text: string): TokenLiquidityRequest | null {
  const found = text.match(/(?<![0-9a-zA-Z])0x[0-9a-fA-F]{40}(?![0-9a-zA-Z])/g);
  if (!found || found.length !== 1) return null;
  if (/0x[0-9a-fA-F]{41,}/.test(text)) return null;
  const rest = text.replace(found[0], ' ').toLowerCase();
  const chains = new Set<string>();
  for (const w of rest.match(/[a-z]+/g) ?? []) if (Object.hasOwn(CHAIN_WORDS, w)) chains.add(CHAIN_WORDS[w]);
  if (chains.size !== 1) return null;
  // The address must be the only non-chain, non-filler token: "aave-v3 0x... on base" keeps the old path.
  // Parenthetical examples ("(e.g. Uniswap)") are dropped before the check.
  const words = rest.replace(/\([^)]*\)/g, ' ').replace(/['\u2019]/g, '').match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? [];
  for (const w of words) if (!Object.hasOwn(CHAIN_WORDS, w) && !FILLER.has(w)) return null;
  const chain = [...chains][0];
  return { address: found[0].toLowerCase(), chain, network: NETWORKS[chain] };
}

let cache = new PublicBodyCache(128, CACHE_TTL_MS, () => Date.now());
let budget = new StartBudget(20, 60_000, () => Date.now());
let backoffUntil = 0;
export function resetTokenLiquidityForTests(): void {
  cache = new PublicBodyCache(128, CACHE_TTL_MS, () => Date.now());
  budget = new StartBudget(20, 60_000, () => Date.now());
  backoffUntil = 0;
}

type Stage = 'backoff' | 'budget' | 'http_429' | 'http_403' | 'http_401' | 'http_4xx' | 'http_5xx' | 'timeout' | 'transport' | 'body_read' | 'parse' | 'not_found' | 'persist';
/**
 * Our own failed write, answered as a limitation rather than as a source outage. The aggregator was read
 * and gave us a reserve we then failed to evidence, so naming GeckoTerminal here would tell the caller the
 * source could not be read, and recording an upstream error would count our disk as the source's failure.
 */
function persistFailed(req: TokenLiquidityRequest): Record<string, unknown> {
  logStage('persist');
  const reason = 'the liquidity value was read but its evidence could not be stored, so no value is claimed; token_liquidity_usd and tvl_usd are null, not zero';
  const evidence = JSON.stringify({ reason_code: 'RECEIPT_PERSIST_FAILED', stage: 'persist', token_address: req.address, chain: req.chain, checked_at: new Date().toISOString(), scope: 'nothing is claimed; the value that was read is withheld' });
  const receipt = makeReceipt(INTENT, 'local:receipt_persist_failed', evidence, reason);
  const served = unstoredReceipt(receipt);
  return envelope(INTENT, {
    protocol_or_chain: req.address, token_address: req.address, chain: req.chain, symbol: null,
    token_liquidity_usd: null, tvl_usd: null, tvl_usd_scope: TVL_USD_SCOPE, top_pool: null, price_usd: null,
    as_of: null, source_url: null, liquidity_scope: TOKEN_LIQUIDITY_SENTENCE,
    measured: false, reason_code: 'RECEIPT_PERSIST_FAILED', reason_code_detail: 'persist', reason, receipt_stored: false,
  }, served as unknown as ReturnType<typeof makeReceipt>, {
    answer: `No liquidity value is claimed for ${req.address} on ${req.chain}: ${reason}. No pool or chain was substituted for it, and no receipt was written for this answer.`,
    verdict: 'unverified',
    confidence: 0,
    source: `no verified value; stage RECEIPT_PERSIST_FAILED at ${new Date().toISOString()}`,
  });
}

function logStage(stage: Stage): void {
  try { console.info(JSON.stringify({ event: 'token_liquidity_stage_failed', stage })); } catch { /* logging never changes a response */ }
}
function refusedByUs(error: unknown): Stage | null {
  const s = (error as { tokenLiquidityStage?: Stage } | null)?.tokenLiquidityStage;
  return s === 'backoff' || s === 'budget' ? s : null;
}

async function readToken(url: string, key: string) {
  return cache.get(key, async () => {
    const now = Date.now();
    if (now < backoffUntil) throw Object.assign(new Error('token liquidity backoff'), { tokenLiquidityStage: 'backoff' });
    if (!budget.take()) throw Object.assign(new Error('token liquidity budget'), { tokenLiquidityStage: 'budget' });
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([
        withGeckoRetry((_a, rem) => { recordGeckoCall(); return readPublicBody(url, 300_000, Math.min(READ_TIMEOUT_MS, rem), undefined, ACCEPT); }, { deadlineAt: Date.now() + READ_DEADLINE_MS, retryTransport: false, canStart: () => budget.take() }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('token liquidity deadline'), { tokenLiquidityStage: 'timeout' })), READ_DEADLINE_MS); }),
      ]).finally(() => clearTimeout(timer!));
    } catch (e) {
      logGecko429(e);
      const failure = publicSourceFailure(e);
      if (failure === 'http_429' || failure === 'http_403') {
        const bucket = retryAfterBucket(e) ?? 'absent';
        backoffUntil = Date.now() + (failure === 'http_429' && (bucket === 'absent' || bucket === 'le_60s' || bucket === 'unparseable') ? BACKOFF_SHORT_MS : BACKOFF_LONG_MS);
        console.info(JSON.stringify(failure === 'http_429'
          ? { event: 'liquidity_backoff_set', cause: 'http_429', retry_after: bucket, limit_scope: limitScope(e) ?? 'other' }
          : { event: 'liquidity_backoff_set', cause: 'http_403' }));
      }
      throw e;
    }
  });
}

const round2 = (v: number): number => Math.round(v * 100) / 100;
function finiteNumber(v: unknown): number | null {
  if (typeof v === 'string' && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(v.trim())) { const n = Number(v); return Number.isFinite(n) ? n : null; }
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return null;
}

/** A stage the source failed at is a limitation of the answer, not a refusal of it: a 5xx disqualifies the
 *  intent at the node and reads as no response, while a 200 with the value null keeps it qualified and says
 *  exactly which stage produced nothing. The stage is carried in reason_code_detail and in the prose. */
function unavailable(req: TokenLiquidityRequest, stage: Stage): Record<string, unknown> {
  logStage(stage);
  recordUpstreamError('geckoterminal', 'TOKEN_LIQUIDITY_UNAVAILABLE');
  const retry = stage === 'backoff' || stage === 'http_429' || stage === 'http_403' ? 'retry after the source throttle clears' : stage === 'budget' ? 'retry shortly, source read budget used' : 'retry shortly';
  const reason = `GeckoTerminal token liquidity is unavailable (${stage}); ${retry}`;
  const evidence = JSON.stringify({ reason_code: 'TOKEN_LIQUIDITY_UNAVAILABLE', stage, token_address: req.address, chain: req.chain, checked_at: new Date().toISOString(), scope: 'nothing was measured; no liquidity value is asserted' });
  const receipt = makeReceipt(INTENT, `local:token_liquidity_${stage}`, evidence, reason);
  const served = unstoredReceipt(receipt);
  return envelope(INTENT, {
    protocol_or_chain: req.address, token_address: req.address, chain: req.chain, symbol: null,
    token_liquidity_usd: null, tvl_usd: null, tvl_usd_scope: TVL_USD_SCOPE, top_pool: null, price_usd: null,
    as_of: null, source_url: null, liquidity_scope: TOKEN_LIQUIDITY_SENTENCE,
    measured: false, reason_code: 'TOKEN_LIQUIDITY_UNAVAILABLE', reason_code_detail: stage, reason, receipt_stored: false,
  }, served as unknown as ReturnType<typeof makeReceipt>, {
    answer: `No liquidity value was measured for ${req.address} on ${req.chain}: ${reason}. token_liquidity_usd and tvl_usd are null (not zero), no pool or chain was substituted for them, and no receipt was written for this answer.`,
    verdict: 'unverified',
    confidence: 0,
    source: 'no verified value; the source did not give us one',
  });
}
function notFound(): never {
  logStage('not_found');
  throw unprocessable('TOKEN_LIQUIDITY_NOT_FOUND', 'GeckoTerminal reports no pool liquidity for this token contract on the named chain. No liquidity value asserted.');
}

export async function handleTokenPoolLiquidity(req: TokenLiquidityRequest): Promise<Record<string, unknown>> {
  const url = `https://api.geckoterminal.com/api/v2/networks/${req.network}/tokens/${req.address}?include=top_pools`;
  let body: { url: string; raw: string; fetchedAt: string };
  try {
    body = await readToken(url, `${req.network}:${req.address}`);
  } catch (e) {
    const ours = refusedByUs(e);
    if (ours) return unavailable(req, ours);
    const f = publicSourceFailure(e);
    if (f === 'http_4xx' && publicSourceStatus(e) === 401) return unavailable(req, 'http_401');
    if (f === 'http_4xx') notFound();
    if (f === 'http_429' || f === 'http_403' || f === 'http_5xx' || f === 'timeout' || f === 'body_read') return unavailable(req, f);
    if ((e as { tokenLiquidityStage?: Stage } | null)?.tokenLiquidityStage === 'timeout') return unavailable(req, 'timeout');
    return unavailable(req, 'transport');
  }
  let json: any;
  try { json = JSON.parse(body.raw); } catch { return unavailable(req, 'parse'); }
  const data = json?.data, a = data?.attributes;
  if (data?.type !== 'token' || data.id !== `${req.network}_${req.address}` || typeof a?.address !== 'string' || a.address.toLowerCase() !== req.address || typeof a.symbol !== 'string') return unavailable(req, 'parse');
  const reserve = finiteNumber(a.total_reserve_in_usd);
  if (reserve === null || reserve < 0) notFound();
  const price = finiteNumber(a.price_usd);
  const listed = new Set<string>((data.relationships?.top_pools?.data ?? []).map((p: any) => String(p?.id)));
  let top: { name: string; address: string; dex: string | null; reserve_in_usd: number } | null = null;
  let topRaw = -1;
  for (const p of Array.isArray(json.included) ? json.included : []) {
    const pa = p?.attributes, r = finiteNumber(pa?.reserve_in_usd);
    if (p?.type !== 'pool' || r === null || typeof pa?.name !== 'string' || typeof pa?.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(pa.address)) continue;
    if (p.id !== `${req.network}_${pa.address.toLowerCase()}` || (listed.size > 0 && !listed.has(p.id))) continue;
    if (r > topRaw) {
      topRaw = r;
      const dex = p.relationships?.dex?.data?.id;
      top = { name: pa.name, address: pa.address.toLowerCase(), dex: typeof dex === 'string' && /^[-a-zA-Z0-9_]{1,100}$/.test(dex) ? dex : null, reserve_in_usd: round2(r) };
    }
  }
  const liquidity = round2(reserve);
  const asOf = body.fetchedAt;
  const symbol = a.symbol.slice(0, 40);
  const receipt = makeReceipt(INTENT, url, body.raw, '1/1 primary source');
  receipt.fetched_at = asOf;
  try { await saveReceipt(receipt, body.raw); } catch { return persistFailed(req); }
  const fields = {
    protocol_or_chain: req.address,
    token_address: req.address,
    chain: req.chain,
    symbol,
    token_liquidity_usd: liquidity,
    tvl_usd: liquidity,
    tvl_usd_scope: TVL_USD_SCOPE,
    top_pool: top,
    price_usd: price,
    as_of: asOf,
    source_url: url,
    liquidity_scope: TOKEN_LIQUIDITY_SENTENCE,
  };
  const poolText = top ? ` Largest pool: ${top.name}${top.dex ? ` on ${top.dex}` : ''}, pool ${top.address}, reserve ${top.reserve_in_usd} USD.` : '';
  return envelope(INTENT, fields, receipt, {
    answer: `${symbol} (${req.address}) on ${req.chain}: ${liquidity} USD of ${TOKEN_LIQUIDITY_SENTENCE}.${poolText}${price !== null ? ` Token price ${price} USD.` : ''} ${NOT_TVL_SENTENCE} Source is a model-free third-party aggregator (GeckoTerminal); values are as of fetch time ${asOf}, not an executable-depth quote.`,
    verdict: 'verified',
    confidence: 0.8,
    source: `GeckoTerminal API (${url}), third-party aggregator, value as of fetch time`,
  });
}
