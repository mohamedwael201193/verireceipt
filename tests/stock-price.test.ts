import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/stock-price-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { resetEquityCacheForTests(); vi.unstubAllGlobals(); });
import { resetEquityCacheForTests } from "../src/handlers/equityQuoteCache";
import { handleStockPrice, parseYahooChart } from "../src/handlers/stockPrice";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";
const fixture = (name: string) => readFileSync(join(__dirname, "fixtures/stock-price", name), "utf8");
// Real Yahoo chart API bodies, retrieved 2026-11-23.
const aapl = fixture("yahoo-chart-aapl.json");
const unknown = fixture("yahoo-chart-unknown.json");
function stub(body: string | null): void {
  vi.stubGlobal("fetch", async () => {
    if (body === null) throw new Error("test source outage");
    return new Response(body, { status: 200 });
  });
}
describe("STOCK_PRICE_US_EQUITY", () => {
  it("validates before fetching", async () => {
    await expect(handleStockPrice({})).rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
    for (const t of ["AAPL;DROP", "TOOLONGTICKER", "1234"]) {
      await expect(handleStockPrice({ ticker: t })).rejects.toMatchObject({ status: 400, code: "INVALID_TICKER" });
    }
  });
  it("serves the real Yahoo quote, delay-labelled, with a receipt over the exact body", async () => {
    stub(aapl);
    const result = await handleStockPrice({ ticker: "aapl" });
    expect(result.ticker).toBe("AAPL");
    expect(result.price_usd).toBe(342.56);
    expect(result.exchange).toBe("NasdaqGS");
    expect(result.market_time).toBe(new Date(1795208402 * 1000).toISOString());
    expect(String(result.answer)).toContain("may be delayed");
    expect(String(result.answer)).toContain("NOT a guaranteed real-time quote");
    expect(result.confidence).toBe(0.9);
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; intent: string };
    expect(receipt.intent).toBe("STOCK_PRICE_US_EQUITY");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    expect(JSON.parse(stored.evidence.toString("utf8")).raw_body).toBe(aapl);
  });
  it("accepts BRK.B and asks Yahoo for BRK-B, refusing a mismatched answer", () => {
    const b = JSON.parse(aapl);
    b.chart.result[0].meta.symbol = "BRK-B";
    const q = parseYahooChart(JSON.stringify(b), "BRK-B");
    expect(q.symbol).toBe("BRK-B");
    try { parseYahooChart(aapl, "MSFT"); throw new Error("should have thrown"); }
    catch (e) { expect((e as { code?: string }).code).toBe("TICKER_NOT_FOUND"); }
  });
  it("an unknown or delisted ticker is 422, never an invented price", async () => {
    stub(unknown);
    await expect(handleStockPrice({ ticker: "ZZZQ" })).rejects.toMatchObject({ status: 422, code: "TICKER_NOT_FOUND" });
  });
  it("non-equity or non-USD instruments are out of scope", () => {
    const b = JSON.parse(aapl);
    b.chart.result[0].meta.instrumentType = "CRYPTOCURRENCY";
    b.chart.result[0].meta.currency = "USD";
    for (const edit of [b]) {
      try { parseYahooChart(JSON.stringify(edit), "AAPL"); throw new Error("should have thrown"); }
      catch (e) { expect((e as { code?: string }).code).toBe("NOT_US_EQUITY"); }
    }
    b.chart.result[0].meta.instrumentType = "EQUITY";
    b.chart.result[0].meta.currency = "EUR";
    try { parseYahooChart(JSON.stringify(b), "AAPL"); throw new Error("should have thrown"); }
    catch (e) { expect((e as { code?: string }).code).toBe("NOT_US_EQUITY"); }
  });
  it("a missing price is 422, an out-of-contract-range price is refused", () => {
    const b = JSON.parse(aapl);
    delete b.chart.result[0].meta.regularMarketPrice;
    try { parseYahooChart(JSON.stringify(b), "AAPL"); throw new Error("should have thrown"); }
    catch (e) { expect((e as { code?: string }).code).toBe("NO_USABLE_PRICE"); }
    b.chart.result[0].meta.regularMarketPrice = 0;
    try { parseYahooChart(JSON.stringify(b), "AAPL"); throw new Error("should have thrown"); }
    catch (e) { expect((e as { code?: string }).code).toBe("NO_USABLE_PRICE"); }
  });
  it("a Yahoo outage answers a limitation with the price null and the class carried", async () => {
    stub(null);
    const out = await handleStockPrice({ ticker: "AAPL" }) as any;
    expect(out).not.toHaveProperty("status");
    expect(out.measured).toBe(false);
    expect(out.price_usd).toBeNull();
    expect(out.ticker).toBeNull();
    expect(out.verdict).toBe("unverified");
    expect(out.reason_code).toBe("YAHOO_UNREACHABLE");
    expect(String(out.answer)).toContain("the price is unknown, not zero");
  });
  it("GET /v1/stock-price is wired", async () => {
    const app = buildServer();
    expect(app.hasRoute({ method: "GET", url: "/v1/stock-price" })).toBe(true);
    stub(aapl);
    const res = await app.inject({ method: "GET", url: "/v1/stock-price?ticker=AAPL" });
    expect(res.statusCode).toBe(200);
    expect(res.json().price_usd).toBe(342.56);
    await app.close();
  });
});

describe('stock source time and result identity boundaries',()=>{
 it('accepted real AAPL capture retains exact source time and source price',()=>{
  const body=aapl,meta=JSON.parse(body).chart.result[0].meta;
  const quote=parseYahooChart(body,'AAPL');expect(quote.price).toBe(meta.regularMarketPrice);expect(quote.marketTime).toBe(new Date(meta.regularMarketTime*1000).toISOString());
 });
 it.each([0,-1,null,'1795467601',Infinity,1e30,1795467601.5])('invalid source time %j never becomes a current quote',regularMarketTime=>{
  const j=JSON.parse(aapl);j.chart.result[0].meta.regularMarketTime=regularMarketTime;expect(()=>parseYahooChart(JSON.stringify(j),'AAPL')).toThrowError(expect.objectContaining({code:'YAHOO_BAD_BODY'}));
 });
 it('future source quote time refuses while a prior-session time is preserved, not refreshed',()=>{
  const j=JSON.parse(aapl),now=Date.parse('2026-11-24T00:00:00Z');j.chart.result[0].meta.regularMarketTime=now/1000+61;
  expect(()=>parseYahooChart(JSON.stringify(j),'AAPL',now)).toThrowError(expect.objectContaining({code:'YAHOO_BAD_BODY'}));
  const q=parseYahooChart(aapl,'AAPL',now);expect(q.marketTime).toBe(new Date(JSON.parse(aapl).chart.result[0].meta.regularMarketTime*1000).toISOString());
 });
 it.each([[],{},[{meta:{}} ,{meta:{}}]])('malformed/multiple instrument result refuses %j',result=>{
  const j=JSON.parse(aapl);j.chart.result=result;expect(()=>parseYahooChart(JSON.stringify(j),'AAPL')).toThrowError(expect.objectContaining({code:'YAHOO_BAD_BODY'}));
 });
});

// The second leg: Yahoo is primary, and when Yahoo cannot be read at all the Nasdaq quote keeps the
// intent alive instead of answering a null price. The answer names the leg that served, that leg's own
// timestamp and the age of the read, and claims no quorum.
const nasdaqBody = JSON.stringify({ data: { symbol: "AAPL", primaryData: { lastSalePrice: "$347.79", lastTradeTimestamp: "Dec 7, 2026 6:45 AM ET", isRealTime: true } } });
function stubLegs(plan: { yahoo: number | "network"; nasdaq?: { status: number; body?: string } }) {
  vi.stubGlobal("fetch", async (u: unknown) => {
    const url = String(u);
    if (url.includes("api.nasdaq.com")) {
      const n = plan.nasdaq ?? { status: 500 };
      return new Response(n.body ?? "{}", { status: n.status });
    }
    if (plan.yahoo === "network") throw new Error("test yahoo outage");
    return new Response(plan.yahoo === 429 ? "Too Many Requests" : "{}", { status: plan.yahoo });
  });
}
describe("second equity quote leg", () => {
  it("serves the Nasdaq quote as single_source when Yahoo refuses, naming the source and its own timestamp", async () => {
    stubLegs({ yahoo: 429, nasdaq: { status: 200, body: nasdaqBody } });
    const out = await handleStockPrice({ ticker: "AAPL" }) as any;
    expect(out.verdict).toBe("single_source");
    expect(out.confidence).toBe(0.6);
    expect(out.price_usd).toBe(347.79);
    expect(out.price_source).toBe("nasdaq");
    expect(String(out.answer)).toContain("Nasdaq's own last sale timestamped Dec 7, 2026 6:45 AM ET");
    expect(String(out.answer)).toContain("A single source is not a quorum");
    expect(String(out.answer)).toContain("http_429");
    expect(String(out.answer)).toContain("may be delayed");
    expect(String(out.answer)).not.toContain("real-time quote");
    expect(String(out.source)).toContain("api.nasdaq.com");
  });
  it("answers unverified with the Yahoo class when both legs fail", async () => {
    stubLegs({ yahoo: 429, nasdaq: { status: 500 } });
    const out = await handleStockPrice({ ticker: "AAPL" }) as any;
    expect(out.verdict).toBe("unverified");
    expect(out.price_usd).toBeNull();
    expect(out.upstream_failure).toBe("http_429");
    expect(String(out.answer)).not.toContain("347.79");
  });
  it("does not serve a Nasdaq body that is not a quote", async () => {
    stubLegs({ yahoo: 429, nasdaq: { status: 200, body: "<!DOCTYPE html><html><body>429</body></html>" } });
    const out = await handleStockPrice({ ticker: "AAPL" }) as any;
    expect(out.verdict).toBe("unverified");
    expect(out.price_usd).toBeNull();
  });
  it("keeps a caller refusal a refusal: an unknown ticker is not rescued by the second leg", async () => {
    stubLegs({ yahoo: 200, nasdaq: { status: 404 } });
    await expect(handleStockPrice({ ticker: "ZZZZZ" })).rejects.toThrow();
  });
});
