// STOCK_PRICE_US_EQUITY second leg: Nasdaq's public quote endpoint, keyless.
// This leg exists so a Yahoo refusal at our egress (http_429 today) does not
// make the intent a zero. It never replaces Yahoo when Yahoo answers: it is the
// leg that keeps the answer alive, and the answer names which source served,
// that source's own timestamp, and how old the read is.
// Not a real-time guarantee: Nasdaq's own last-sale time is quoted verbatim and
// the quote may be delayed, exactly as the Yahoo leg is described.
import { upstreamUnavailable, unprocessable } from "../core/errors";

export interface NasdaqQuote {
  symbol: string;
  price: number;
  sourceTimeText: string;
  isRealTime: boolean;
  url: string;
  fetchedAt: string;
  raw: string;
}

const SYMBOL_OK = /^[A-Z][A-Z0-9.-]{0,6}$/;

export function nasdaqQuoteUrl(symbol: string): string {
  return `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/info?assetclass=stocks`;
}

/** "$347.79" -> 347.79; "1,234.5" -> 1234.5; anything else -> null. */
export function parseNasdaqPrice(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const cleaned = text.replace(/[$,\s]/g, "");
  if (!/^(0|[1-9]\d*)(\.\d+)?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function parseNasdaqQuote(raw: string, wantSymbol: string): NasdaqQuote {
  let body: any;
  try { body = JSON.parse(raw); } catch { throw upstreamUnavailable("NASDAQ_BAD_BODY", "Nasdaq returned a non-JSON body"); }
  const data = body?.data;
  if (!data || typeof data !== "object") throw unprocessable("TICKER_NOT_FOUND", `Nasdaq carried no quote for ${wantSymbol}`);
  const symbol = typeof data.symbol === "string" ? data.symbol.trim().toUpperCase() : "";
  if (!symbol) throw upstreamUnavailable("NASDAQ_BAD_BODY", "Nasdaq body has no symbol");
  if (symbol !== wantSymbol.toUpperCase()) {
    throw unprocessable("TICKER_NOT_FOUND", `Nasdaq answered for ${symbol}, not ${wantSymbol}; refusing a mismatched quote`);
  }
  const primary = data.primaryData;
  const price = parseNasdaqPrice(primary?.lastSalePrice);
  if (price === null) throw unprocessable("NO_USABLE_PRICE", `Nasdaq carried no usable last sale price for ${wantSymbol}`);
  const sourceTimeText = typeof primary?.lastTradeTimestamp === "string" && primary.lastTradeTimestamp.trim()
    ? primary.lastTradeTimestamp.trim()
    : "";
  return {
    symbol, price, sourceTimeText,
    isRealTime: primary?.isRealTime === true,
    url: nasdaqQuoteUrl(wantSymbol), fetchedAt: new Date().toISOString(), raw,
  };
}

export async function fetchNasdaqQuote(symbol: string, timeoutMs = 4000): Promise<NasdaqQuote> {
  if (!SYMBOL_OK.test(symbol)) throw unprocessable("TICKER_NOT_FOUND", `Nasdaq leg does not accept ${symbol}`);
  const url = nasdaqQuoteUrl(symbol);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  let raw: string;
  try {
    const res = await fetch(url, {
      redirect: "error", signal: abort.signal,
      headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (compatible; VeriReceipt/2.0 equity quote observer)" },
    });
    if (!res.ok) { try { await res.body?.cancel(); } catch { /* body already closed */ } throw upstreamUnavailable("NASDAQ_UNREACHABLE", `Nasdaq quote HTTP ${res.status}`); }
    raw = await res.text();
  } catch (err) {
    if (err instanceof Error && "code" in err) throw err;
    throw upstreamUnavailable("NASDAQ_UNREACHABLE", `Nasdaq quote fetch failed: ${err instanceof Error ? err.message : "unknown error"}`);
  } finally { clearTimeout(timer); }
  return parseNasdaqQuote(raw, symbol);
}

/** Closed label for a failed Nasdaq leg; never the error text or URL. */
export function nasdaqFailureLabel(err: unknown): "http_4xx" | "http_5xx" | "timeout" | "network" | "parse" | "other" {
  const e = err as { code?: string; status?: number; message?: string; name?: string } | undefined;
  if (e?.code === "NASDAQ_BAD_BODY") return "parse";
  const m = e?.message ?? "";
  const status = /HTTP (\d{3})/.exec(m)?.[1];
  if (status) return status.startsWith("5") ? "http_5xx" : "http_4xx";
  if (e?.name === "AbortError" || /abort/i.test(m)) return "timeout";
  if (/fetch failed|network|ENOTFOUND|EAI_AGAIN|ECONN/i.test(m)) return "network";
  return "other";
}

/** Two legs disagree when their last prices differ by more than 0.5% of the larger. */
export function legsDisagree(a: number, b: number): boolean {
  const larger = Math.max(Math.abs(a), Math.abs(b));
  if (larger === 0) return false;
  return Math.abs(a - b) / larger > 0.005;
}
