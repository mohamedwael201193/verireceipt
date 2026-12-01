// STOCK_PRICE_US_EQUITY: the YAHOO_UNREACHABLE refusal carries a closed answer_class.upstream_failure label and nothing else changes.
// Transport is a stub (no live call). The failure responses are bodyless HTTP statuses or thrown transport errors; no Yahoo body is involved.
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
const call = async (ms = 1500) => { const p = handleStockPrice({ ticker: "AAPL" }).then(() => null as any, (e: any) => e); await vi.advanceTimersByTimeAsync(ms); return p; };
const label = (e: any) => answerDiagnostics("STOCK_PRICE_US_EQUITY", e).answerClass;
const reply = (status: number) => vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status })));
it.each([[403, "http_403"], [429, "http_429"], [500, "http_5xx"], [503, "http_5xx"], [502, "http_5xx"], [504, "http_5xx"], [599, "http_5xx"], [499, "other"]] as const)("HTTP %s gives upstream_failure %s with the refusal unchanged", async (status, want) => {
  reply(status);
  const e = await call();
  expect(e).toMatchObject({ status: 502, code: "YAHOO_UNREACHABLE" });
  expect(String(e.message)).toBe(`Yahoo chart fetch failed: Yahoo HTTP ${status}`);
  expect(label(e)).toEqual({ upstream_failure: want });
});
it("an active 429 cooldown makes no request and is still http_429", async () => {
  const f = vi.fn(async () => new Response(null, { status: 429 })); vi.stubGlobal("fetch", f);
  await call(); const e = await call();
  expect(f).toHaveBeenCalledTimes(1);
  expect(e).toMatchObject({ status: 502, code: "YAHOO_UNREACHABLE" });
  expect(label(e)).toEqual({ upstream_failure: "http_429" });
});
it("a source timeout is timeout, then the local drain is local_capacity (not an upstream status)", async () => {
  const f = vi.fn(() => new Promise<Response>(() => {})); vi.stubGlobal("fetch", f);
  const e = await call(6000);
  expect(e).toMatchObject({ status: 502, code: "YAHOO_UNREACHABLE" });
  expect(label(e)).toEqual({ upstream_failure: "timeout" });
  const again = await call();
  expect(f).toHaveBeenCalledTimes(1);
  expect(again).toMatchObject({ status: 502, code: "YAHOO_UNREACHABLE" });
  expect(label(again)).toEqual({ upstream_failure: "local_capacity" });
});
it("a transport failure is network, a missing body is parse, anything else is other", async () => {
  vi.stubGlobal("fetch", async () => { throw new TypeError("fetch failed"); });
  expect(label(await call())).toEqual({ upstream_failure: "network" });
  resetEquityCacheForTests();
  vi.stubGlobal("fetch", async () => new Response(null, { status: 200 }));
  expect(label(await call())).toEqual({ upstream_failure: "parse" });
  resetEquityCacheForTests();
  vi.stubGlobal("fetch", async () => { throw new Error("test source outage"); });
  const e = await call();
  expect(e).toMatchObject({ status: 502, code: "YAHOO_UNREACHABLE" });
  expect(label(e)).toEqual({ upstream_failure: "other" });
  resetEquityCacheForTests();
  reply(404);
  expect(label(await call())).toEqual({ upstream_failure: "other" });
});
it("the label never carries error text, a URL or a ticker", async () => {
  reply(403);
  const e = await call();
  expect(Object.keys(label(e))).toEqual(["upstream_failure"]);
  expect(["http_403", "http_429", "http_5xx", "timeout", "network", "parse", "local_capacity", "other"]).toContain(label(e).upstream_failure);
  expect(JSON.stringify(label(e))).not.toMatch(/AAPL|yahoo|query1|finance/i);
  expect(yahooFailureLabel(null)).toBe("other");
  expect(yahooFailureLabel("boom")).toBe("other");
});
it("failures that already carry their own code (bad body, unknown ticker) keep their own refusal and get no label", async () => {
  vi.stubGlobal("fetch", async () => new Response("{not json", { status: 200 }));
  const e = await call();
  expect(e).toMatchObject({ status: 502, code: "YAHOO_BAD_BODY" });
  expect(label(e) ?? {}).not.toHaveProperty("upstream_failure");
});
