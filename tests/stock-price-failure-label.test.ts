// STOCK_PRICE_US_EQUITY: an upstream failure is answered as a limitation (200, every field null, verdict
// unverified) that carries the closed answer_class.upstream_failure label it always carried. A 5xx from us
// disqualifies the intent at the node and a price that is unknown must never read as a price of zero, so the
// refusal became an answer; the label is what still proves which upstream class produced it. A refusal that
// comes from our own input validation is caller-shaped and still refuses.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/stock-failure-label-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { resetEquityCacheForTests } from "../src/handlers/equityQuoteCache";
import { handleStockPrice, yahooFailureLabel } from "../src/handlers/stockPrice";
import { answerDiagnostics } from "../src/core/answerClass";
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime("2026-12-01T17:30:00Z"); resetEquityCacheForTests(); });
afterEach(() => { vi.useRealTimers(); resetEquityCacheForTests(); vi.unstubAllGlobals(); });
const call = async (ms = 1500) => { const p = handleStockPrice({ ticker: "AAPL" }).then((r) => r as any, (e: any) => e); await vi.advanceTimersByTimeAsync(ms); return p; };
const label = (out: any) => answerDiagnostics("STOCK_PRICE_US_EQUITY", out).answerClass;
/** The answered limitation shape, asserted on every failure pin below. */
const answeredNothing = (out: any) => {
  expect(out).not.toHaveProperty("status");
  expect(out.measured).toBe(false);
  expect(out.ticker).toBeNull();
  expect(out.price_usd).toBeNull();
  expect(out.market_time).toBeNull();
  expect(out.verdict).toBe("unverified");
  expect(out.confidence).toBe(0);
  expect(out.receipt_stored).toBe(false);
};
const reply = (status: number) => vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status })));
describe("an upstream failure answers a limitation and carries its class", () => {
  it.each([[403, "http_403"], [429, "http_429"], [500, "http_5xx"], [503, "http_5xx"], [502, "http_5xx"], [504, "http_5xx"], [599, "http_5xx"], [499, "other"]] as const)("HTTP %s answers YAHOO_UNREACHABLE with upstream_failure %s", async (status, want) => {
    reply(status);
    const out = await call();
    answeredNothing(out);
    expect(out.reason_code).toBe("YAHOO_UNREACHABLE");
    expect(String(out.answer)).toContain("the price is unknown, not zero");
    expect(label(out)).toEqual({ upstream_failure: want });
  });
  it("an active 429 cooldown makes no request and is still http_429", async () => {
    const f = vi.fn(async () => new Response(null, { status: 429 })); vi.stubGlobal("fetch", f);
    await call(); const out = await call();
    expect(f).toHaveBeenCalledTimes(1);
    answeredNothing(out);
    expect(out.reason_code).toBe("YAHOO_UNREACHABLE");
    expect(label(out)).toEqual({ upstream_failure: "http_429" });
  });
  it("a source timeout is timeout, then the local drain is local_capacity (not an upstream status)", async () => {
    const f = vi.fn(() => new Promise<Response>(() => {})); vi.stubGlobal("fetch", f);
    const out = await call(6000);
    answeredNothing(out);
    expect(label(out)).toEqual({ upstream_failure: "timeout" });
    const again = await call();
    expect(f).toHaveBeenCalledTimes(1);
    answeredNothing(again);
    expect(again.reason_code).toBe("YAHOO_UNREACHABLE");
    expect(label(again)).toEqual({ upstream_failure: "local_capacity" });
  });
  it("a transport failure is network, a missing body is parse, anything else is other", async () => {
    vi.stubGlobal("fetch", async () => { throw new TypeError("fetch failed"); });
    const net = await call(); answeredNothing(net); expect(label(net)).toEqual({ upstream_failure: "network" });
    resetEquityCacheForTests();
    vi.stubGlobal("fetch", async () => new Response(null, { status: 200 }));
    const parse = await call(); answeredNothing(parse); expect(label(parse)).toEqual({ upstream_failure: "parse" });
    resetEquityCacheForTests();
    vi.stubGlobal("fetch", async () => { throw new Error("test source outage"); });
    const other = await call();
    answeredNothing(other);
    expect(other.reason_code).toBe("YAHOO_UNREACHABLE");
    expect(label(other)).toEqual({ upstream_failure: "other" });
    resetEquityCacheForTests();
    reply(404);
    expect(label(await call())).toEqual({ upstream_failure: "other" });
  });
  it("the label never carries error text, a URL or a ticker", async () => {
    reply(403);
    const out = await call();
    expect(Object.keys(label(out)!)).toEqual(["upstream_failure"]);
    expect(["http_403", "http_429", "http_5xx", "timeout", "network", "parse", "local_capacity", "other"]).toContain(label(out)!.upstream_failure);
    expect(JSON.stringify(label(out))).not.toMatch(/AAPL|yahoo|query1|finance/i);
    expect(yahooFailureLabel(null)).toBe("other");
    expect(yahooFailureLabel("boom")).toBe("other");
  });
  it("a body we cannot read is answered as YAHOO_BODY_UNREADABLE and gets no upstream label", async () => {
    vi.stubGlobal("fetch", async () => new Response("{not json", { status: 200 }));
    const out = await call();
    answeredNothing(out);
    expect(out.reason_code).toBe("YAHOO_BODY_UNREADABLE");
    expect(String(out.answer)).toContain("body shape rejected");
    expect(label(out) ?? {}).not.toHaveProperty("upstream_failure");
  });
  it("a caller-shaped refusal still refuses and is never dressed as an answer", async () => {
    const f = vi.fn(async () => new Response(null, { status: 200 })); vi.stubGlobal("fetch", f);
    await expect(handleStockPrice({})).rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
    await expect(handleStockPrice({ ticker: "AAPL;DROP" })).rejects.toMatchObject({ status: 400, code: "INVALID_TICKER" });
    expect(f).not.toHaveBeenCalled();
  });
});
