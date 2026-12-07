import {fetchYahooBody} from './yahooTransport';
// STOCK_PRICE_US_EQUITY — GET /v1/stock-price?ticker=AAPL
//
// Zero-LLM. Serves the latest quote for a US-listed equity from the
// Yahoo Finance chart API, with a SHA-256 receipt over the exact
// upstream response body.
//
// Intent contract (https://devnode.telegraphprotocol.com/engine/v1/intents/STOCK_PRICE_US_EQUITY,
// read 2026-11-22): request ticker (string, e.g. AAPL); scored response
// price_usd (number, range [0.01, 1e6]).
//
// SOURCE: Yahoo Finance chart API (query1.finance.yahoo.com), keyless
// and unauthenticated, probed live 2026-11-23. Evaluated and rejected:
//   - Stooq CSV (the research plan's pick): now sits behind a JS
//     proof-of-work browser challenge — not served to a server honestly.
//   - CNBC quote webservice: HTTP 403 from this egress.
//   - api.nasdaq.com: vendor error for the quote endpoint.
//   - TradingView scanner: HTTP 405.
// So this is a SINGLE source, named honestly, confidence 0.9 — there is
// no second independent keyless feed to agree with, and no price is
// ever averaged or invented.
//
// DELAY HONESTY (standing rule): the quote is Yahoo's latest
// regularMarketPrice with Yahoo's own regularMarketTime. It is NEVER
// presented as real-time: the answer names the exchange timestamp and
// says the quote may be delayed (Yahoo serves delayed data for many
// listings). Freshness is what the source says it is.
//
// SCOPE GUARD: a US-listed instrument quoted in USD is served — an EQUITY share,
// or an ETF, which is served with a sentence in the answer saying plainly that it
// is a fund and not a single US equity share. Crypto, indices and non-USD listings
// are 422 NOT_US_EQUITY: the contract scores a US equity price, and a refusal with
// no answer field scores zero where a real price with a disclosed limitation does not.
import { ApiError, badRequest, isCallerRefusal, unprocessable, upstreamUnavailable } from "../core/errors";
import { answerDiagnostics, withAnswerClass } from "../core/answerClass";
import { unmeasuredAnswer } from "../core/params";
import { envelope, makeReceipt } from "../core/receipt";
import { cachedEquityQuote, assertYahooAllowed, noteYahooRateLimit } from "./equityQuoteCache";
import { saveReceipt } from "../core/storage";

const SOURCE_TIMEOUT_MS = 5000;
const UA = "VeriReceipt/2.0 stock-price observer (+https://verireceipt.vercel.app)";

async function fetchText(url:string):Promise<string>{return fetchYahooBody(url,assertYahooAllowed,noteYahooRateLimit);}

const TICKER_RE = /^[A-Za-z]{1,5}([.-][A-Za-z]{1,2})?$/;

export interface YahooQuote {
  symbol: string; price: number; currency: string; instrumentType: string;
  marketTime: string; exchange: string;
}

export function parseYahooChart(raw: string, wantSymbol: string, nowMs=Date.now()): YahooQuote {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw upstreamUnavailable("YAHOO_BAD_BODY", "Yahoo returned a non-JSON body");
  }
  const chart = (parsed as { chart?: { result?: unknown; error?: { code?: string } | null } }).chart;
  if (!chart) throw upstreamUnavailable("YAHOO_BAD_BODY", "Yahoo body has no chart object");
  if (chart.result === null || chart.error) {
    throw unprocessable("TICKER_NOT_FOUND", `no Yahoo chart for ${wantSymbol}; the symbol may not exist or may be delisted`);
  }
  if(!Array.isArray(chart.result)||chart.result.length!==1)throw upstreamUnavailable('YAHOO_BAD_BODY','Yahoo chart must contain exactly one matching instrument');
  const meta = (chart.result as { meta?: unknown }[])[0]?.meta as Record<string, unknown> | undefined;
  if (!meta) throw upstreamUnavailable("YAHOO_BAD_BODY", "Yahoo result has no meta");
  if (typeof meta.symbol !== "string" || meta.symbol.toUpperCase() !== wantSymbol.toUpperCase()) {
    throw unprocessable("TICKER_NOT_FOUND", `Yahoo answered for ${String(meta.symbol)}, not ${wantSymbol}; refusing a mismatched quote`);
  }
  const instrumentType = typeof meta.instrumentType === "string" ? meta.instrumentType : "";
  if ((instrumentType !== "EQUITY" && instrumentType !== "ETF") || meta.currency !== "USD") {
    throw unprocessable("NOT_US_EQUITY", `${wantSymbol} is ${String(meta.instrumentType)} in ${String(meta.currency)}; only USD US-listed equities and ETFs are served`);
  }
  const price = meta.regularMarketPrice;
  if (typeof price !== "number" || !Number.isFinite(price) || price < 0.01 || price > 1e6) {
    throw unprocessable("NO_USABLE_PRICE", `Yahoo carried no usable regular-market price for ${wantSymbol} (market may be closed with no last price)`);
  }
  const mt = meta.regularMarketTime;
  if (typeof mt !== "number" || !Number.isSafeInteger(mt) || mt<=0 || !Number.isFinite(new Date(mt*1000).getTime()) || mt*1000>nowMs+60000) {
    throw upstreamUnavailable("YAHOO_BAD_BODY", "Yahoo meta has no valid non-future regularMarketTime");
  }
  return { symbol: meta.symbol, price, currency: "USD", instrumentType,
    marketTime: new Date(mt * 1000).toISOString(),
    exchange: typeof meta.fullExchangeName === "string" ? meta.fullExchangeName : String(meta.exchangeName ?? "unknown") };
}

export const INTENT = "STOCK_PRICE_US_EQUITY";

export type YahooFailureLabel = "http_403" | "http_429" | "http_5xx" | "timeout" | "network" | "parse" | "local_capacity" | "other";
/** Reduce a failed Yahoo read to a closed label. Never the error text, status code text or URL. */
export function yahooFailureLabel(err: unknown): YahooFailureLabel {
  try {
    const e = err as { status?: unknown; timeout?: unknown; localCapacity?: unknown; name?: unknown; message?: unknown; cause?: unknown } | null;
    if (e === null || typeof e !== "object") return "other";
    if (e.localCapacity === true) return "local_capacity";
    if (e.timeout === true || e.name === "AbortError" || e.name === "TimeoutError") return "timeout";
    if (e.status === 403) return "http_403";
    if (e.status === 429) return "http_429";
    if (typeof e.status === "number" && e.status >= 500 && e.status <= 599) return "http_5xx";
    const m = typeof e.message === "string" ? e.message : "";
    if (m === "Yahoo body missing" || m === "Yahoo body exceeds limit") return "parse";
    if (err instanceof TypeError || (typeof e.cause === "object" && e.cause !== null && typeof (e.cause as { code?: unknown }).code === "string")) return "network";
    return "other";
  } catch { return "other"; }
}

/** Every field a caller reads for this intent stays present and null when no quote could be read. */
/** stale is null, not false: no quote was read, so there is no observation whose staleness could be
 *  false, and false beside "no price was measured" reads as a fresh measurement of nothing. */
const STOCK_EMPTY = { ticker: null, price_usd: null, currency: "USD", exchange: null, market_time: null, as_of: null, fetched_at: null, stale: null as boolean | null, quote_age_seconds: null, acquisition_age_seconds: null, source_market_age_seconds: null };
/** Why no price was measured, in the caller's words. A source that did not answer, or answered a body we
 *  cannot read as a quote, is a limitation of the answer, not a refusal of it: a 5xx disqualifies the intent
 *  at the node, and a price that is unknown must never read as a price of zero. */
function stockReason(code: string): [string, string] {
  switch (code) {
    case "YAHOO_BAD_BODY": return ["YAHOO_BODY_UNREADABLE", "the Yahoo chart body could not be read as a quote for this ticker (body shape rejected), so no price was measured; the price is unknown, not zero"];
    case "YAHOO_UNREACHABLE": return ["YAHOO_UNREACHABLE", "the Yahoo chart source could not be read, so no price was measured; the price is unknown, not zero"];
    case "QUOTE_OBSERVATION_TOO_OLD": return ["QUOTE_OBSERVATION_TOO_OLD", "the only available quote was older than the 60 second bound, so it was not served and no price is claimed"];
    case "RECEIPT_PERSIST_FAILED": return ["RECEIPT_PERSIST_FAILED", "the quote could not be evidenced because the receipt could not be stored, so no price is claimed"];
    default: return ["YAHOO_UNAVAILABLE", "the quote read could not be completed, so no price was measured; the price is unknown, not zero"];
  }
}

export async function handleStockPrice(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  try { return await stockPrice(query ?? {}); }
  catch (error) {
    // A request the caller can fix keeps its refusal; only a failure on our side or the source's is answered.
    if (isCallerRefusal(error)) throw error;
    const [code, reason] = stockReason(error instanceof ApiError ? error.code : "");
    const answered = await unmeasuredAnswer(INTENT, code, reason, STOCK_EMPTY);
    // The upstream class computed where the failure happened rides the answered payload, so the
    // fixed label (http_403, http_429, http_5xx, timeout, parse) is still logged for an outage.
    const carried = answerDiagnostics(INTENT, error).answerClass;
    // Every transport class is carried the same way, including a body that arrived and could not be read.
    const klass = carried ?? (error instanceof ApiError && error.code === "YAHOO_BAD_BODY" ? { upstream_failure: "parse" } : undefined);
    return klass ? withAnswerClass(answered, INTENT, klass) : answered;
  }
}

async function stockPrice(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const rawTicker = query.ticker?.trim();
  if (!rawTicker) throw badRequest("MISSING_PARAM", "ticker is required");
  if (!TICKER_RE.test(rawTicker)) throw badRequest("INVALID_TICKER", "ticker must be 1-5 letters, optional .X class suffix (e.g. AAPL, BRK.B)");
  // Yahoo spells class shares with a dash (BRK-B); accept both, serve Yahoo's spelling.
  const ticker = rawTicker.toUpperCase().replace(".", "-");
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=1d`;
  const observation = await cachedEquityQuote(ticker, () => fetchText(url), body => { parseYahooChart(body, ticker); },{freshMs:55_000,maxAgeMs:60_000}).catch((err: unknown) => {
    if (err instanceof Error && "code" in err) throw err;
    throw withAnswerClass(upstreamUnavailable("YAHOO_UNREACHABLE", `Yahoo chart fetch failed: ${err instanceof Error ? err.message : "unknown error"}`), INTENT, { upstream_failure: yahooFailureLabel(err) });
  });
  const {body: raw, fetchedAt, staleReason} = observation;
  const quote = parseYahooChart(raw, ticker);
  const asOf = fetchedAt;
  const stale = Boolean(staleReason), ageSeconds = Math.floor((Date.now()-Date.parse(fetchedAt))/1000);
  if(!Number.isFinite(ageSeconds)||ageSeconds<0||ageSeconds>=60)throw upstreamUnavailable('QUOTE_OBSERVATION_TOO_OLD','Yahoo acquisition age must be under60seconds');
  const marketAgeSeconds=Math.max(0,Math.floor((Date.now()-Date.parse(quote.marketTime))/1000));
  const evidence = JSON.stringify({ ticker, as_of: asOf, quote, stale, stale_reason: staleReason, quote_age_seconds: ageSeconds, acquisition_age_seconds:ageSeconds, source_market_age_seconds:marketAgeSeconds,
    source_policy: "Yahoo Finance chart API, keyless unauthenticated; single source, honestly named; quote is Yahoo's latest regular-market price, may be delayed, never presented as real-time",
    raw_body: raw, fetched_at: fetchedAt });
  const receipt = makeReceipt(INTENT, url, evidence, "Yahoo chart API single source; the quote is Yahoo's own, with Yahoo's exchange timestamp");
  receipt.fetched_at = fetchedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  const isEtf = quote.instrumentType === "ETF";
  return envelope(INTENT, { ticker: quote.symbol, price_usd: quote.price, currency: "USD", instrument_type: quote.instrumentType,
    exchange: quote.exchange, market_time: quote.marketTime, as_of: asOf, fetched_at: fetchedAt, stale, quote_age_seconds: ageSeconds, acquisition_age_seconds:ageSeconds, source_market_age_seconds:marketAgeSeconds, ...(stale ? {stale_reason:staleReason} : {}) }, receipt, {
    answer: `${stale ? "STALE CACHED QUOTE, not current market data. " : ""}${quote.symbol}: $${quote.price} USD on ${quote.exchange}, Yahoo Finance quote timestamped ${quote.marketTime}. ` +
      `${isEtf ? "This is an ETF (an exchange-traded fund), not a single US equity share: the price is the fund's own market price, not a company's share price. " : ""}` +
      `This is Yahoo's latest regular-market price and may be delayed (Yahoo serves delayed data for many listings); it is NOT a guaranteed real-time quote. Single source: Yahoo Finance chart API. Original quote acquired ${fetchedAt}, age ${ageSeconds}s. ${stale ? staleReason + "; exact original observation retained, no price or timestamp updated." : "Acquisition/cache age under60seconds; source timestamp may be older, including the last market close."}`,
    verdict: stale ? "stale" : "verified",
    confidence: stale ? 0.5 : 0.9,
    source: `${url}; Yahoo Finance chart API single source, quote may be delayed, never presented as real-time; exchange timestamp ${quote.marketTime}; fetched ${fetchedAt}`,
  });
}
