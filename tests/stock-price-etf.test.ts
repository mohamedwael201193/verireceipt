import { afterAll, afterEach, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/stock-price-etf-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { resetEquityCacheForTests(); vi.unstubAllGlobals(); });
import { resetEquityCacheForTests } from "../src/handlers/equityQuoteCache";
import { handleStockPrice, parseYahooChart } from "../src/handlers/stockPrice";

// Real Yahoo chart body for a US-listed equity, retrieved 2026-11-23, relabelled as an ETF.
const aapl = readFileSync(join(__dirname, "fixtures/stock-price/yahoo-chart-aapl.json"), "utf8");
const etfBody = () => {
  const b = JSON.parse(aapl);
  b.chart.result[0].meta.symbol = "SPY";
  b.chart.result[0].meta.instrumentType = "ETF";
  b.chart.result[0].meta.regularMarketPrice = 684.11;
  return JSON.stringify(b);
};
function stub(body: string): void {
  vi.stubGlobal("fetch", async () => new Response(body, { status: 200 }));
}

it("a US-listed ETF is served with its price and says plainly it is a fund, not a share", async () => {
  stub(etfBody());
  const out = await handleStockPrice({ ticker: "SPY" });
  expect(out.ticker).toBe("SPY");
  expect(out.price_usd).toBe(684.11);
  expect(out.instrument_type).toBe("ETF");
  expect(String(out.answer)).toContain("This is an ETF");
  expect(String(out.answer)).toContain("not a single US equity share");
  expect(String(out.answer)).toContain("may be delayed");
  expect(out.verdict).toBe("verified");
});

it("an equity answer never carries the ETF sentence", async () => {
  stub(aapl);
  const out = await handleStockPrice({ ticker: "AAPL" });
  expect(out.instrument_type).toBe("EQUITY");
  expect(String(out.answer)).not.toContain("This is an ETF");
});

it("crypto, indices and non-USD listings stay out of scope", async () => {
  for (const [type, currency] of [["CRYPTOCURRENCY", "USD"], ["INDEX", "USD"], ["ETF", "EUR"]] as const) {
    const b = JSON.parse(aapl);
    b.chart.result[0].meta.instrumentType = type;
    b.chart.result[0].meta.currency = currency;
    let code: string | undefined;
    try { parseYahooChart(JSON.stringify(b), "AAPL"); } catch (e) { code = (e as { code?: string }).code; }
    expect(code).toBe("NOT_US_EQUITY");
  }
});
