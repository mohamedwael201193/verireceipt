// A served 200 body must carry the declared scored field it logs. Before this, a limitation body answered
// upstream_failure absent while the request_complete log line carried answer_class.upstream_failure http_429,
// so the one field a grader reads for STOCK_PRICE_US_EQUITY was missing on the path where we knew the class.
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/answer-class-body-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { buildServer } from "../src/server";
import { answerDiagnostics, fillKnownClassFields, withAnswerClass } from "../src/core/answerClass";
import { resetEquityCacheForTests } from "../src/handlers/equityQuoteCache";
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetEquityCacheForTests(); });

it("a stock-price limitation body carries the upstream_failure it logs (http_429)", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 429 })));
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const app = buildServer();
  try {
    const res = await app.inject({ method: "GET", url: "/v1/stock-price?ticker=AAPL" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(body.measured).toBe(false);
    expect(body.price_usd).toBeNull();
    expect(body.upstream_failure).toBe("http_429");
    const rows = log.mock.calls.map((c) => { try { return JSON.parse(String(c[0])); } catch { return null; } })
      .filter((r): r is Record<string, any> => r !== null && r.event === "request_complete" && r.intent === "STOCK_PRICE_US_EQUITY");
    expect(rows.length).toBe(1);
    expect(rows[0].answer_class.upstream_failure).toBe(body.upstream_failure);
  } finally { await app.close(); }
});

it.each(["rate_limited", "unreachable"] as const)("a declared class field the body left null takes the %s class the log records", (shape) => {
  const payload: Record<string, unknown> = { token: "0xabc", chain: "ethereum", holders_count: null, token_symbol: null, upstream_name: null, upstream_failure: null, measured: false, verdict: "unverified" };
  withAnswerClass(payload, "TOKEN_HOLDER_COUNT_GENERAL", { upstream_name: "geckoterminal", upstream_failure: shape });
  fillKnownClassFields("TOKEN_HOLDER_COUNT_GENERAL", payload);
  const logged = answerDiagnostics("TOKEN_HOLDER_COUNT_GENERAL", payload).answerClass!;
  expect(payload.upstream_failure).toBe(shape);
  expect(payload.upstream_failure).toBe(logged.upstream_failure);
  // upstream_name stays a log-only diagnostic: it is in answer_class and must not be published in the body.
  expect(logged.upstream_name).toBe("geckoterminal");
  expect(payload.upstream_name).toBeNull();
});

it("filling never overwrites a value the body already carries, and never copies an undeclared key", () => {
  // A body that already answered the field keeps its own value even when the class disagrees.
  const carried: Record<string, unknown> = { upstream_failure: "timeout", measured: false, verdict: "unverified" };
  withAnswerClass(carried, "STOCK_PRICE_US_EQUITY", { upstream_failure: "http_429" });
  fillKnownClassFields("STOCK_PRICE_US_EQUITY", carried);
  expect(carried.upstream_failure).toBe("timeout");
  // An absent declared field is filled, and nothing outside the declared list is added.
  const absent: Record<string, unknown> = { measured: false, verdict: "unverified" };
  withAnswerClass(absent, "STOCK_PRICE_US_EQUITY", { upstream_failure: "http_429" });
  fillKnownClassFields("STOCK_PRICE_US_EQUITY", absent);
  expect(absent.upstream_failure).toBe("http_429");
  expect(Object.keys(absent).sort()).toEqual(["measured", "upstream_failure", "verdict"]);
  // An intent with no declared class list gets nothing at all.
  const undeclared: Record<string, unknown> = { measured: false, verdict: "unverified" };
  withAnswerClass(undeclared, "WASH_TRADING_DETECTION_GENERAL", { upstream_failure: "http_429" });
  fillKnownClassFields("WASH_TRADING_DETECTION_GENERAL", undeclared);
  expect(Object.keys(undeclared).sort()).toEqual(["measured", "verdict"]);
});

it("a successful measurement never gains the failure class, even when the handler recorded one", () => {
  const measured: Record<string, unknown> = { price_usd: 345.87, measured: true, verdict: "verified" };
  withAnswerClass(measured, "STOCK_PRICE_US_EQUITY", { upstream_failure: "http_429" });
  fillKnownClassFields("STOCK_PRICE_US_EQUITY", measured);
  expect(measured).not.toHaveProperty("upstream_failure");
  expect(Object.keys(measured).sort()).toEqual(["measured", "price_usd", "verdict"]);
});
