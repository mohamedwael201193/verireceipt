import {resetFxObservationsForTests} from '../src/handlers/fxObservations';
// Tests for src/handlers/currencyConvert.ts (CURRENCY_EXCHANGE_CONVERT).
// Handler paths are driven by a stubbed global fetch (all five rate
// sources); the LIVE tests at the bottom hit the real keyless APIs.
// Hermetic DB via a unique scratch SQLITE_PATH per run.

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { join, resolve } from "path";

const SCRATCH_PARENT = resolve(process.cwd(), "..", "tmp");
mkdirSync(SCRATCH_PARENT, { recursive: true });
const SCRATCH_DIR = mkdtempSync(join(SCRATCH_PARENT, "fx-test-"));
process.env.SQLITE_PATH = join(SCRATCH_DIR, "verireceipt.sqlite");

afterAll(() => {
  rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

import { ApiError } from "../src/core/errors";
import { sha256Hex } from "../src/core/receipt";
import { getReceiptEvidence } from "../src/core/storage";
import { AGREEMENT_TOLERANCE, INTENT, fxLogLine, handleFx, quoteExchangeRateApi, settleWithStragglerGrace } from "../src/handlers/currencyConvert";

describe("settleWithStragglerGrace coverage accounting", () => {
  it("pending results are dense, explicit undefined slots and late completions cannot mutate the snapshot", async () => {
    let complete!: (value: string) => void;
    const late = new Promise<string>((resolve) => { complete = resolve; });
    const results = await settleWithStragglerGrace([Promise.resolve("a"), Promise.resolve("b"), late], 10, 500);
    expect(results).toHaveLength(3);
    expect(2 in results).toBe(true);
    let visited = 0;
    results.forEach(() => visited++);
    expect(visited).toBe(3);
    expect(results[2]).toBeUndefined();
    complete("late");
    await Promise.resolve(); await Promise.resolve();
    expect(results[2]).toBeUndefined();
  });
  it("two null coverage misses cannot start the grace and discard a later real answer", async () => {
    const result = await settleWithStragglerGrace([
      Promise.resolve(null), Promise.resolve(null),
      new Promise<string>((resolve) => setTimeout(() => resolve("real quote"), 60)),
    ], 10, 500);
    expect(result[2]).toEqual({ status: "fulfilled", value: "real quote" });
  });
  it("healthy negative control retains every fulfilled result", async () => {
    const results = await settleWithStragglerGrace([Promise.resolve("a"), Promise.resolve("b"), Promise.resolve("c")], 10, 500);
    expect(results.map((r) => r?.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
  });
});

const SHA256_RE = /^[0-9a-f]{64}$/;

/** Pin the handler's clock to a fixture's publication day, so "is the fixing
 * today's session?" is answered against the fixture rather than the wall clock.
 * shouldAdvanceTime keeps real time flowing, so the per-source budgets still fire. */
function atFixingDay(iso: string): void {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date(iso));
}

function frankfurterBody(rate: number, date = "2026-11-21"): string {
  return JSON.stringify({ amount: 1.0, base: "USD", date, rates: { EUR: rate } });
}
function openErBody(rate: number, date = "Sat, 22 Nov 2026 00:02:32 +0000"): string {
  return JSON.stringify({
    result: "success", base_code: "USD",
    time_last_update_utc: date,
    rates: { EUR: rate, EGP: 47.65 },
  });
}
function fawazBody(rate: number, date = "2026-11-21"): string {
  return JSON.stringify({ date, usd: { eur: rate, egp: 47.61 } });
}

function vatcomplyBody(rate: number, date = "2026-11-21"): string {
  return JSON.stringify({ date, base: "USD", rates: { EUR: rate } });
}
function floatratesBody(rate: number, date = "Sat, 21 Nov 2026 23:59:00 GMT"): string {
  return JSON.stringify({ eur: { code: "EUR", rate: String(rate), date, inverseRate: "1" } });
}

function exchangeRateApiBody(rate: number, date = "Mon, 23 Nov 2026 00:02:27 +0000", to = "EUR"): string {
  return JSON.stringify({
    result: "success",
    time_last_update_utc: date,
    base_code: "USD",
    rates: { [to]: rate },
  });
}

interface StubOpts {
  frankfurter?: string | "ERR" | "HANG";
  openEr?: string | "ERR" | "HANG";
  fawaz?: string | "ERR" | "HANG";
  vatcomply?: string | "ERR" | "HANG";
  floatrates?: string | "ERR" | "HANG";
  exchangeRateApi?: string | "ERR" | "HANG";
}

/** Stub global fetch across all five FX sources. "ERR" = source down;
 * "HANG" = source never answers (the 4 s per-source budget is NOT
 * shortened in tests — the failover assertions prove a hung source
 * never delays the answer). */
function stubFxSources(opts: StubOpts, counts?: { exchangeRateApi?: number }): void {
  resetFxObservationsForTests();
  const fetchStub = (url: unknown) => {
    const u = String(url);
    const pick = (body: string | "ERR" | "HANG" | undefined, label: string): Promise<Response> => {
      if (body === "ERR") return Promise.reject(new Error(`${label} down`));
      if (body === "HANG") return new Promise<Response>(() => {});
      if (body === undefined) return Promise.reject(new Error(`unexpected fetch to ${u}`));
      return Promise.resolve(new Response(body, { status: 200 }));
    };
    if (u.includes("v6.exchangerate-api.com")) {
      if (counts) counts.exchangeRateApi = (counts.exchangeRateApi ?? 0) + 1;
      return pick(opts.exchangeRateApi, "exchangerate-api");
    }
    if (u.includes("frankfurter")) return pick(opts.frankfurter, "frankfurter");
    if (u.includes("open.er-api")) return pick(opts.openEr, "open.er-api");
    if (u.includes("jsdelivr")) return pick(opts.fawaz, "fawaz");
    if (u.includes("vatcomply")) return pick(opts.vatcomply, "vatcomply");
    if (u.includes("floatrates")) return pick(opts.floatrates, "floatrates");
    return Promise.reject(new Error(`unexpected fetch to ${u}`));
  };
  vi.stubGlobal("fetch", fetchStub);
}

afterEach(() => { resetFxObservationsForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function expectApiError(p: Promise<unknown>, status: number, code: string): Promise<void> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    const e = err as ApiError;
    expect(e.status).toBe(status);
    expect(e.code).toBe(code);
    return;
  }
  throw new Error("expected ApiError " + status + " " + code);
}

describe("fxLogLine (unit, no network)", () => {
  const T0 = Date.parse("2026-11-23T01:16:59.000Z");
  it("ok line: codes uppercased, amount echoed, wall time in ms", () => {
    const line = fxLogLine(
      { from_currency: "usd", to_currency: "eur", amount: "100" },
      { ok: true },
      T0,
      T0 + 1234,
    );
    expect(line).toBe(
      "verireceipt: fx_request at=2026-11-23T01:16:59.000Z from=USD to=EUR amount=100 result=ok ms=1234",
    );
  });

  it("error line carries the ApiError status and code", () => {
    const line = fxLogLine(
      { from_currency: "USD", to_currency: "EUR" },
      { ok: false, status: 502, code: "FX_SOURCES_DISAGREE" },
      T0,
      T0 + 42,
    );
    expect(line).toContain("result=error 502 FX_SOURCES_DISAGREE");
    expect(line).toContain("amount=-");
    expect(line).toContain("ms=42");
  });

  it("caller input is whitelisted: long, malformed or newline-bearing values log as -", () => {
    const line = fxLogLine(
      {
        from_currency: "USD\nforged: admin",
        to_currency: "EUROPEANCENTRALBANK",
        amount: "1; drop table--",
      },
      { ok: true },
      T0,
      T0,
    );
    expect(line).toContain("from=-");
    expect(line).toContain("to=-");
    expect(line).toContain("amount=-");
    expect(line).not.toContain("\n");
    expect(line).not.toContain("forged");
    expect(line).not.toContain("drop");
  });

  it("no caller identity fields are present even if supplied", () => {
    const line = fxLogLine(
      { from_currency: "USD", to_currency: "EUR", amount: "5", ip: "203.0.113.7", authorization: "Bearer x" },
      { ok: true },
      T0,
      T0 + 1,
    );
    expect(line).not.toContain("203.0.113.7");
    expect(line).not.toContain("Bearer");
  });
});

describe("handleFx validation (stubbed, no network use)", () => {
  it("missing from/to -> 400 MISSING_PARAM", async () => {
    await expectApiError(handleFx({}), 400, "MISSING_PARAM");
    await expectApiError(handleFx({ from_currency: "USD" }), 400, "MISSING_PARAM");
    await expectApiError(handleFx({ to_currency: "EUR" }), 400, "MISSING_PARAM");
  });

  it("non-ISO codes -> 400 INVALID_CURRENCY", async () => {
    await expectApiError(handleFx({ from_currency: "US", to_currency: "EUR" }), 400, "INVALID_CURRENCY");
    await expectApiError(handleFx({ from_currency: "USD1", to_currency: "EUR" }), 400, "INVALID_CURRENCY");
    await expectApiError(handleFx({ from_currency: "USD'; DROP--", to_currency: "EUR" }), 400, "INVALID_CURRENCY");
  });

  it("bad amounts -> 400 INVALID_AMOUNT", async () => {
    await expectApiError(handleFx({ from_currency: "USD", to_currency: "EUR", amount: "abc" }), 400, "INVALID_AMOUNT");
    await expectApiError(handleFx({ from_currency: "USD", to_currency: "EUR", amount: "-5" }), 400, "INVALID_AMOUNT");
    await expectApiError(handleFx({ from_currency: "USD", to_currency: "EUR", amount: "0" }), 400, "INVALID_AMOUNT");
    await expectApiError(handleFx({ from_currency: "USD", to_currency: "EUR", amount: "1e13" }), 400, "INVALID_AMOUNT");
  });
});

describe("handleFx answers (stubbed sources)", () => {
  it("all sources agree -> the ECB rate is served at confidence 1.0 with a recomputable receipt", async () => {
    atFixingDay("2026-11-21T19:12:00Z");
    stubFxSources({
      frankfurter: frankfurterBody(0.91),
      openEr: openErBody(0.9102),
      fawaz: fawazBody(0.9099),
      vatcomply: vatcomplyBody(0.9101),
      floatrates: floatratesBody(0.91),
    });
    const result = await handleFx({ from_currency: "USD", to_currency: "EUR", amount: "10" });
    expect(result.converted_amount).toBeCloseTo(9.1, 6);
    expect(result.rate).toBeCloseTo(0.91, 6);
    expect(result.verdict).toBe("verified");
    expect(result.confidence).toBe(1.0);
    expect(result.sources_used).toHaveLength(1);
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; intent: string };
    expect(receipt.intent).toBe(INTENT);
    expect(receipt.raw_response_sha256).toMatch(SHA256_RE);
    const ev = await getReceiptEvidence(receipt.receipt_id);
    expect(ev.found).toBe(true);
    expect(sha256Hex(ev.evidence!)).toBe(receipt.raw_response_sha256);
    const parsed = JSON.parse(ev.evidence!.toString("utf8")) as { sources: Array<{ raw_body: string }> };
    expect(parsed.sources).toHaveLength(4);
  });

  it("a fixing dated the current session is served, the later-dated others only cross-check", async () => {
    atFixingDay("2026-11-20T19:12:00Z");
    stubFxSources({
      frankfurter: frankfurterBody(0.90992, "2026-11-20"),
      vatcomply: vatcomplyBody(0.909918, "2026-11-20"),
      floatrates: floatratesBody(0.90995, "Fri, 20 Nov 2026 23:59:00 GMT"),
      openEr: openErBody(0.911256, "Sun, 22 Nov 2026 00:02:32 +0000"),
      fawaz: fawazBody(0.91158, "2026-11-22"),
    });
    const result = await handleFx({ from_currency: "USD", to_currency: "EUR", amount: "100" });
    expect(result.rate).toBeCloseTo(0.90992, 6);
    expect(result.converted_amount).toBeCloseTo(90.992, 6);
    expect(result.verdict).toBe("verified");
    expect(result.confidence).toBe(1.0);
    expect(result.sources_used).toHaveLength(1);
  });

  it("the served fixing keeps its own date and the cross-check dates stay on the observations", async () => {
    atFixingDay("2026-11-20T19:12:00Z");
    stubFxSources({
      frankfurter: frankfurterBody(0.90992, "2026-11-20"),
      openEr: openErBody(0.911256, "Sun, 22 Nov 2026 00:02:32 +0000"),
      fawaz: fawazBody(0.91158, "2026-11-22"),
      vatcomply: vatcomplyBody(0.909918, "2026-11-20"),
      floatrates: floatratesBody(0.910744, "Fri, 20 Nov 2026 23:59:00 GMT"),
    });
    const result = await handleFx({ from_currency: "USD", to_currency: "EUR", amount: "100" });
    expect(result.verdict).toBe("verified");
    expect(result.rate).toBe(0.90992);
    expect(result.converted_amount).toBeCloseTo(90.992, 4);
    expect(result.sources_used).toHaveLength(1);
    expect(result.confidence).toBe(1);
    expect(String(result.answer)).toContain('rate date 2026-11-20');expect(String(result.answer)).toContain('dated 2026-11-22');
    expect(String(result.answer)).toContain('not a five-minute market-freshness claim');

  });

  it("mixed-date quotes serve the ECB rate", async () => {
    atFixingDay("2026-11-20T19:12:00Z");
    stubFxSources({
      frankfurter: frankfurterBody(0.90992, "2026-11-20"),
      openEr: openErBody(0.911134, "Mon, 23 Nov 2026 00:02:32 +0000"),
      fawaz: fawazBody(0.91158016, "2026-11-23"),
      vatcomply: vatcomplyBody(0.909918, "2026-11-20"),
      floatrates: floatratesBody(0.91074399, "Fri, 20 Nov 2026 23:59:00 GMT"),
    });
    const result = await handleFx({ from_currency: "USD", to_currency: "EUR", amount: "100" });
    expect(result.verdict).toBe("verified");
    expect(result.rate).toBe(0.90992);
    expect(result.converted_amount).toBeCloseTo(90.992, 4);
    expect(result.sources_used).toHaveLength(1);
    expect(result.confidence).toBe(1);
    expect(String(result.answer)).toContain('rate date 2026-11-20');
    expect(String(result.answer)).toContain('not a five-minute market-freshness claim');

  });

  it("a spread-out pool still serves the ECB rate, not a pool median", async () => {
    atFixingDay("2026-11-20T19:12:00Z");
    stubFxSources({
      frankfurter: frankfurterBody(0.90992, "2026-11-20"),
      openEr: openErBody(0.911134, "Mon, 23 Nov 2026 00:02:32 +0000"),
      fawaz: fawazBody(0.9124, "2026-11-23"),
      vatcomply: "ERR",
      floatrates: "ERR",
    });
    const result = await handleFx({ from_currency: "USD", to_currency: "EUR", amount: "100" });
    expect(result.verdict).toBe("verified");
    expect(result.rate).toBe(0.90992);
    expect(String(result.answer)).not.toContain("anchored on the tightest agreeing cluster");
    vi.unstubAllGlobals();
  });

  it("two remaining agreeing quotes serve their midpoint", async () => {
    stubFxSources({
      frankfurter: "ERR",
      openEr: openErBody(0.911134, "Mon, 23 Nov 2026 00:02:32 +0000"),
      fawaz: fawazBody(0.91158016, "2026-11-23"),
      vatcomply: "ERR",
      floatrates: floatratesBody(0.91074399, "Fri, 20 Nov 2026 23:59:00 GMT"),
    });
    const result = await handleFx({ from_currency: "USD", to_currency: "EUR", amount: "100" });
    expect(result.verdict).toBe("verified");
    expect(result.rate).toBe((0.911134+0.91158016)/2);
    vi.unstubAllGlobals();
  });

  it("kill-each-source failover: the ECB rate holds unless its source is down, then the other ECB-based source serves", async () => {
    atFixingDay("2026-11-21T19:12:00Z");
    for (const killed of ["frankfurter", "openEr", "fawaz"] as const) {
      const opts: StubOpts = {
        frankfurter: frankfurterBody(0.91),
        openEr: openErBody(0.9101),
        fawaz: fawazBody(0.91),
        vatcomply: vatcomplyBody(0.91),
        floatrates: floatratesBody(0.91005),
      };
      opts[killed] = "ERR";
      stubFxSources(opts);
      const start = Date.now();
      const result = await handleFx({ from_currency: "USD", to_currency: "EUR" });
      const wall = Date.now() - start;
      expect(result.verdict).toBe("verified");
      expect(result.converted_amount).toBeCloseTo(0.91, 6);
      expect(result.confidence).toBe(killed==='frankfurter'?0.9:1);
      expect(result.sources_used).toEqual([killed==='frankfurter'?'vatcomply':'Frankfurter (ECB reference rates)']);
      expect(wall).toBeLessThan(1000); // sub-second failover (owner requirement)
      vi.unstubAllGlobals();
    }
  });

  it("a HUNG source is bounded by the four-second source budget", async () => {
    atFixingDay("2026-11-21T19:12:00Z");
    stubFxSources({
      frankfurter: "HANG",
      openEr: openErBody(0.9101),
      fawaz: fawazBody(0.91),
      vatcomply: vatcomplyBody(0.91),
      floatrates: floatratesBody(0.91),
    });
    const start = Date.now();
    const result = await handleFx({ from_currency: "USD", to_currency: "EUR" });
    const wall = Date.now() - start;
    expect(result.converted_amount).toBeCloseTo(0.91, 6);
    expect(result.confidence).toBe(0.9);
    expect(String(result.source)).toContain("degraded");
    expect(String(result.answer)).toContain("other ECB-based source is served");
    expect(result.sources_used).toEqual(["vatcomply"]);
    expect(wall).toBeLessThan(4500);
  });

  it("two sources down -> single covering source answers at confidence 0.9, honestly labeled", async () => {
    stubFxSources({
      frankfurter: "ERR",
      openEr: openErBody(0.9105),
      fawaz: "ERR",
      vatcomply: "ERR",
      floatrates: "ERR",
    });
    const result = await handleFx({ from_currency: "USD", to_currency: "EUR" });
    expect(result.converted_amount).toBeCloseTo(0.9105, 6);
    expect(result.confidence).toBe(0.9);
    expect(result.sources_used).toEqual(["open.er-api.com"]);
    expect(String(result.source)).toContain("degraded");
  });

  it("all sources erroring with none answering -> 502 FX_SOURCES_DOWN, never an invented rate (review 35)", async () => {
    stubFxSources({ frankfurter: "ERR", openEr: "ERR", fawaz: "ERR", vatcomply: "ERR", floatrates: "ERR" });
    await expectApiError(handleFx({ from_currency: "USD", to_currency: "EUR" }), 502, "FX_SOURCES_DOWN");
  });

  it("sources answering without the pair -> 422 NO_DATA with coverage named (review 35)", async () => {
    stubFxSources({
      frankfurter: JSON.stringify({ amount: 1, base: "USD", date: "2026-11-21", rates: { GBP: 0.79 } }),
      openEr: JSON.stringify({ result: "success", base_code: "USD", time_last_update_utc: "Sat, 22 Nov 2026 00:02:32 +0000", rates: { GBP: 0.79 } }),
      fawaz: JSON.stringify({ date: "2026-11-21", usd: { gbp: 0.79 } }),
      vatcomply: JSON.stringify({ base: "USD", date: "2026-11-21", rates: { GBP: 0.79 } }),
      floatrates: JSON.stringify({ gbp: { code: "GBP", rate: "0.79", date: "Sat, 21 Nov 2026 23:59:00 GMT" } }),
    });
    await expectApiError(handleFx({ from_currency: "USD", to_currency: "EUR" }), 422, "NO_DATA");
  });

  it("other sources far from the ECB rate never move it, and are flagged", async () => {
    stubFxSources({
      frankfurter: frankfurterBody(0.91, "2026-11-21"),
      openEr: openErBody(0.85, "Sat, 21 Nov 2026 00:02:32 +0000"), // 6.6% split, same day
      fawaz: fawazBody(0.92, "2026-11-21"),
      vatcomply: vatcomplyBody(0.93, "2026-11-21"),
      floatrates: floatratesBody(0.94, "Sat, 21 Nov 2026 23:59:00 GMT"),
    });
    const r = await handleFx({ from_currency: "USD", to_currency: "EUR" });
    expect(r.rate).toBe(0.91);
    expect(String(r.answer)).toContain("FLAGGED");
  });

  it("publication-date straddle cannot bypass the disagreement guard", async () => {
    stubFxSources({frankfurter:"ERR",openEr:openErBody(0.95,"Sun, 22 Nov 2026 00:02:32 +0000"),fawaz:fawazBody(0.90,"2026-11-21")});
    await expectApiError(handleFx({from_currency:"USD",to_currency:"EUR"}),502,"FX_SOURCES_DISAGREE");
  });
  it("an agreeing pair can span publication dates, which remain disclosed", async () => {
    stubFxSources({frankfurter:"ERR",openEr:openErBody(0.951,"Sun, 22 Nov 2026 00:02:32 +0000"),fawaz:fawazBody(0.95,"2026-11-21")});
    const out=await handleFx({from_currency:"USD",to_currency:"EUR"});
    expect(out.rate).toBe((.951+.95)/2);expect(out.confidence).toBe(.9);
    expect(String(out.answer)).toContain("2026-11-21");expect(String(out.answer)).toContain("Sun, 22 Nov");
    expect(out.sources_used).toHaveLength(2);
  });

  it("cross-check flag boundary: 1% is the line, and the served value never changes", async () => {
    const base = 0.91;
    const within = base * (1 + AGREEMENT_TOLERANCE * 0.99);
    stubFxSources({
      frankfurter: frankfurterBody(base),
      openEr: openErBody(within),
      fawaz: "ERR",
    });
    const ok = await handleFx({ from_currency: "USD", to_currency: "EUR" });
    expect(ok.verdict).toBe("verified");expect(String(ok.answer)).not.toContain("FLAGGED");
    vi.unstubAllGlobals();
    const beyond = base * 1.02;
    stubFxSources({
      frankfurter: frankfurterBody(base),
      openEr: openErBody(beyond, "Sat, 21 Nov 2026 00:02:32 +0000"), // same date as frankfurter's -> a real same-day disagreement
      fawaz: "ERR",
    });
    const far = await handleFx({ from_currency: "USD", to_currency: "EUR" });
    expect(far.rate).toBe(base);expect(String(far.answer)).toContain("FLAGGED");
  });

  it("codes are case-insensitive (usd/eur resolve)", async () => {
    stubFxSources({
      frankfurter: frankfurterBody(0.91),
      openEr: openErBody(0.91),
      fawaz: fawazBody(0.91),
    });
    const result = await handleFx({ from_currency: "usd", to_currency: "eur" });
    expect(result.from_currency).toBe("USD");
    expect(result.to_currency).toBe("EUR");
  });
});

const FX_LIVE = process.env.FX_LIVE === "1";
describe.skipIf(!FX_LIVE)("handleFx live (real keyless rate APIs, no mocks)", () => {
  it("USD -> EUR answers a plausible rate from real sources with a receipt", async () => {
    const result = await handleFx({ from_currency: "USD", to_currency: "EUR" });
    expect(result.verdict).toBe("verified");
    const rate = result.rate as number;
    // Wide band: any real USD/EUR rate in living memory.
    expect(rate).toBeGreaterThan(0.5);
    expect(rate).toBeLessThan(1.5);
    expect(result.converted_amount).toBeCloseTo(rate, 6);
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string };
    expect(receipt.raw_response_sha256).toMatch(SHA256_RE);
    const ev = await getReceiptEvidence(receipt.receipt_id);
    expect(ev.found).toBe(true);
    expect(sha256Hex(ev.evidence!)).toBe(receipt.raw_response_sha256);
  }, 30000);

  it("USD -> EGP answers via the broad-coverage fallback sources (Frankfurter has no EGP)", async () => {
    const result = await handleFx({ from_currency: "USD", to_currency: "EGP", amount: "100" });
    expect(result.verdict).toBe("verified");
    const rate = result.rate as number;
    expect(rate).toBeGreaterThan(10);
    expect(rate).toBeLessThan(200);
    expect(result.converted_amount).toBeCloseTo(100 * rate, 4);
  }, 30000);
});

describe("keyed ExchangeRate-API sixth leg (EGP panel + NO_DATA fallback only)", () => {
  const KEY = "synthetic-fx-key";
  afterEach(() => { resetFxObservationsForTests();
    delete process.env.EXCHANGE_RATE_API_KEY;
  });

  it("keyed leg is never consulted for the major USD/EUR panel", async () => {
    atFixingDay("2026-11-20T19:12:00Z");
    process.env.EXCHANGE_RATE_API_KEY = KEY;
    const counts: { exchangeRateApi?: number } = {};
    stubFxSources(
      {
        frankfurter: frankfurterBody(0.90992, "2026-11-20"),
        vatcomply: vatcomplyBody(0.909918, "2026-11-20"),
        floatrates: floatratesBody(0.90995, "Fri, 20 Nov 2026 23:59:00 GMT"),
        openEr: openErBody(0.911256, "Sun, 22 Nov 2026 00:02:32 +0000"),
        fawaz: fawazBody(0.91158, "2026-11-22"),
        exchangeRateApi: exchangeRateApiBody(0.911),
      },
      counts,
    );
    const result = await handleFx({ from_currency: "USD", to_currency: "EUR", amount: "100" });
    expect(result.rate).toBeCloseTo(0.90992, 6);
    expect(result.confidence).toBe(1.0);
    expect(result.sources_used).toHaveLength(1);
    expect(counts.exchangeRateApi ?? 0).toBe(0);
  });

  it("EGP panel includes the keyed leg; the median is over the three EGP-capable sources and the key is nowhere in the evidence", async () => {
    process.env.EXCHANGE_RATE_API_KEY = KEY;
    stubFxSources({
      frankfurter: frankfurterBody(0.91),
      vatcomply: vatcomplyBody(0.91),
      floatrates: floatratesBody(0.91),
      openEr: openErBody(0.9101),
      fawaz: fawazBody(0.9099),
      exchangeRateApi: exchangeRateApiBody(47.63, "Mon, 23 Nov 2026 00:02:27 +0000", "EGP"),
    });
    const result = await handleFx({ from_currency: "USD", to_currency: "EGP", amount: "100" });
    // EGP rates: open.er-api 47.65, fawaz 47.61, exchangerate-api 47.63 -> median 47.63.
    expect(result.rate).toBeCloseTo(47.63, 6);
    expect(result.converted_amount).toBeCloseTo(4763, 6);
    expect(result.confidence).toBe(0.9); // three fix sources do not cover EGP: degraded, honestly
    expect(result.sources_used).toHaveLength(3);
    expect(result.sources_used).toContain("exchangerate-api v6");
    const receipt = result.receipt as { receipt_id: string };
    const ev = await getReceiptEvidence(receipt.receipt_id);
    const evidence = ev.evidence!.toString("utf8");
    expect(evidence).toContain("<redacted-key>");
    expect(evidence).not.toContain(KEY);
    expect(String(result.source)).not.toContain(KEY);
  });

  it("long-tail pair only the keyed leg covers is served alone at 0.9 with honest single-source naming", async () => {
    process.env.EXCHANGE_RATE_API_KEY = KEY;
    const counts: { exchangeRateApi?: number } = {};
    stubFxSources(
      {
        frankfurter: frankfurterBody(0.91),
        vatcomply: vatcomplyBody(0.91),
        floatrates: floatratesBody(0.91),
        openEr: openErBody(0.9101),
        fawaz: fawazBody(0.9099),
        exchangeRateApi: exchangeRateApiBody(3.25, "Mon, 23 Nov 2026 00:02:27 +0000", "ZZZ"),
      },
      counts,
    );
    const result = await handleFx({ from_currency: "USD", to_currency: "ZZZ" });
    expect(counts.exchangeRateApi).toBe(1); // fallback fired exactly once, after the panel
    expect(result.verdict).toBe("verified");
    expect(result.rate).toBeCloseTo(3.25, 6);
    expect(result.confidence).toBe(0.9);
    expect(result.sources_used).toEqual(["exchangerate-api v6"]);
    expect(String(result.answer)).toContain("single covering source");
  });

  it("NO_DATA stays 422 with the keyed leg named among the uncovered when it also lacks the pair", async () => {
    process.env.EXCHANGE_RATE_API_KEY = KEY;
    stubFxSources({
      frankfurter: frankfurterBody(0.91),
      vatcomply: vatcomplyBody(0.91),
      floatrates: floatratesBody(0.91),
      openEr: openErBody(0.9101),
      fawaz: fawazBody(0.9099),
      exchangeRateApi: exchangeRateApiBody(1.5, "Mon, 23 Nov 2026 00:02:27 +0000", "QQQ"),
    });
    await expectApiError(handleFx({ from_currency: "USD", to_currency: "ZZZ" }), 422, "NO_DATA");
  });

  it("no key: the leg is silently absent and the NO_DATA shape is unchanged", async () => {
    const counts: { exchangeRateApi?: number } = {};
    stubFxSources(
      {
        frankfurter: frankfurterBody(0.91),
        vatcomply: vatcomplyBody(0.91),
        floatrates: floatratesBody(0.91),
        openEr: openErBody(0.9101),
        fawaz: fawazBody(0.9099),
        exchangeRateApi: exchangeRateApiBody(3.25, "Mon, 23 Nov 2026 00:02:27 +0000", "ZZZ"),
      },
      counts,
    );
    try {
      await handleFx({ from_currency: "USD", to_currency: "ZZZ" });
      throw new Error("expected NO_DATA");
    } catch (err) {
      const e = err as ApiError;
      expect(e.code).toBe("NO_DATA");
      expect(e.message).toContain("answered without it: frankfurter, open-er-api, fawaz, vatcomply, floatrates");
      expect(e.message).not.toContain("exchangerate-api");
    }
    expect(counts.exchangeRateApi ?? 0).toBe(0);
  });

  it("EGP pair, keyed leg errors: the keyless panel answers degraded, naming the leg errored (legs/SOURCES index regression)", async () => {
    process.env.EXCHANGE_RATE_API_KEY = KEY;
    stubFxSources({
      frankfurter: frankfurterBody(0.91),
      vatcomply: vatcomplyBody(0.91),
      floatrates: floatratesBody(0.91),
      openEr: openErBody(0.9101),
      fawaz: fawazBody(0.9099),
      exchangeRateApi: "ERR",
    });
    const result = await handleFx({ from_currency: "USD", to_currency: "EGP" });
    // open.er-api 47.65 + fawaz 47.61 -> lower-median 47.61, leg named errored.
    expect(result.rate).toBeCloseTo(47.61, 6);
    expect(result.confidence).toBe(0.9);
    expect(result.sources_used).toHaveLength(2);
    expect(String(result.source)).toContain("exchangerate-api");
  });

  it("EGP pair, keyed leg answers without EGP: uncovered, not a crash, keyless panel answers (legs/SOURCES index regression)", async () => {
    process.env.EXCHANGE_RATE_API_KEY = KEY;
    stubFxSources({
      frankfurter: frankfurterBody(0.91),
      vatcomply: vatcomplyBody(0.91),
      floatrates: floatratesBody(0.91),
      openEr: openErBody(0.9101),
      fawaz: fawazBody(0.9099),
      exchangeRateApi: exchangeRateApiBody(1.5, "Mon, 23 Nov 2026 00:02:27 +0000", "QQQ"),
    });
    const result = await handleFx({ from_currency: "USD", to_currency: "EGP" });
    expect(result.rate).toBeCloseTo(47.61, 6);
    expect(result.sources_used).toHaveLength(2);
    expect(String(result.source)).toContain("exchangerate-api");
  });

  it("leg errors never carry the key", async () => {
    stubFxSources({ exchangeRateApi: "ERR" });
    try {
      await quoteExchangeRateApi("USD", "EUR", KEY);
      throw new Error("expected the leg to fail");
    } catch (err) {
      expect(String(err)).not.toContain(KEY);
      expect(String(err)).not.toContain("v6.exchangerate-api.com/v6/" + KEY);
    }
  });
});
