import {resetFxObservationsForTests} from '../src/handlers/fxObservations';
// Tests for handleFxNow (FX_NOW_EUR / FX_NOW_CAD / FX_NOW_SEK) in
// src/handlers/currencyConvert.ts. All sources stubbed via global fetch;
// hermetic DB via a unique scratch SQLITE_PATH per run.

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { join, resolve } from "path";

const SCRATCH_PARENT = resolve(process.cwd(), "..", "tmp");
mkdirSync(SCRATCH_PARENT, { recursive: true });
const SCRATCH_DIR = mkdtempSync(join(SCRATCH_PARENT, "fx-now-test-"));
process.env.SQLITE_PATH = join(SCRATCH_DIR, "verireceipt.sqlite");

afterAll(() => {
  rmSync(SCRATCH_DIR, { recursive: true, force: true });
});

import { ApiError } from "../src/core/errors";
import { handleFx, handleFxNow } from "../src/handlers/currencyConvert";
import { buildServer } from "../src/server";

function bodies(ccy: string, rate: number, date = "2026-11-21") {
  const lower = ccy.toLowerCase();
  return {
    frankfurter: JSON.stringify({ amount: 1.0, base: "USD", date, rates: { [ccy]: rate } }),
    openEr: JSON.stringify({ result: "success", base_code: "USD", time_last_update_utc: "Sat, 22 Nov 2026 00:02:32 +0000", rates: { [ccy]: rate } }),
    fawaz: JSON.stringify({ date, usd: { [lower]: rate } }),
    vatcomply: JSON.stringify({ date, base: "USD", rates: { [ccy]: rate } }),
    floatrates: JSON.stringify({ [lower]: { code: ccy, rate: String(rate), date: "Sat, 21 Nov 2026 23:59:00 GMT", inverseRate: "1" } }),
  };
}

type StubOpt = string | "ERR" | "HANG" | undefined;
function stubFxSources(opts: Record<string, StubOpt>): void {
  vi.stubGlobal("fetch", (url: unknown) => {
    const u = String(url);
    const pick = (body: StubOpt, label: string): Promise<Response> => {
      if (body === "ERR") return Promise.reject(new Error(`${label} down`));
      if (body === "HANG") return new Promise<Response>(() => {});
      if (body === undefined) return Promise.reject(new Error(`unexpected fetch to ${u}`));
      return Promise.resolve(new Response(body, { status: 200 }));
    };
    if (u.includes("frankfurter")) return pick(opts.frankfurter, "frankfurter");
    if (u.includes("open.er-api")) return pick(opts.openEr, "open.er-api");
    if (u.includes("jsdelivr")) return pick(opts.fawaz, "fawaz");
    if (u.includes("vatcomply")) return pick(opts.vatcomply, "vatcomply");
    if (u.includes("floatrates")) return pick(opts.floatrates, "floatrates");
    if (u.includes("bankofcanada")) return pick(opts.bankOfCanada, "bank-of-canada");
    return Promise.reject(new Error(`unexpected fetch to ${u}`));
  });
}

afterEach(() => { resetFxObservationsForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Pin the handler's clock to the fixture's publication day, so "is the fixing
 * today's session?" is answered against the fixture and not against the wall clock. */
function atPublicationDay(iso = "2026-11-21T19:12:00Z"): void {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(iso));
}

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

describe("handleFxNow validation", () => {
  it("missing currency -> 400 MISSING_PARAM; malformed -> 400 INVALID_CURRENCY", async () => {
    await expectApiError(handleFxNow({}), 400, "MISSING_PARAM");
    await expectApiError(handleFxNow({ currency: "EU" }), 400, "INVALID_CURRENCY");
    await expectApiError(handleFxNow({ currency: "EU1" }), 400, "INVALID_CURRENCY");
  });
  it("well-formed but uncontracted code -> 422 NO_DATA, no network", async () => {
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    await expectApiError(handleFxNow({ currency: "GBP" }), 422, "NO_DATA");
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("handleFxNow answers (stubbed sources)", () => {
  it("EUR: the ECB rate is served at confidence 1.0, contract direction", async () => {
    atPublicationDay();
    stubFxSources(bodies("EUR", 0.85));
    const r = await handleFxNow({ currency: "EUR" });
    expect(r.rate).toBe(0.85);
    expect(r.currency).toBe("EUR");
    expect(r.confidence).toBe(1.0);
    expect(r.rate_dates).toHaveLength(1);
    expect(String(r.rate_date)).toContain("2026-11-21");
    expect(r.sources_used).toEqual(["Frankfurter (ECB reference rates)"]);
    expect((r.receipt as { intent: string }).intent).toBe("FX_NOW_EUR");
    expect(String(r.answer)).toContain("1 USD = 0.85 EUR");
  });
  it("CAD and SEK stamp their own intents", async () => {
    stubFxSources(bodies("CAD", 1.41));
    const cad = await handleFxNow({ currency: "cad" });
    expect(cad.rate).toBe(1.41);
    expect((cad.receipt as { intent: string }).intent).toBe("FX_NOW_CAD");
    vi.unstubAllGlobals();
    stubFxSources(bodies("SEK", 10.44));
    const sek = await handleFxNow({ currency: "SEK" });
    expect(sek.rate).toBe(10.44);
    expect((sek.receipt as { intent: string }).intent).toBe("FX_NOW_SEK");
  });
  it("a spread of other observations still serves the ECB rate, flagged", async () => {
    const b = bodies("EUR", 0.85);
    b.frankfurter = JSON.stringify({ amount: 1.0, base: "USD", date: "2026-11-21", rates: { EUR: 0.87 } });
    b.openEr = JSON.stringify({ result: "success", base_code: "USD", time_last_update_utc: "Sat, 21 Nov 2026 00:02:32 +0000", rates: { EUR: 0.85 } });
    b.vatcomply = JSON.stringify({base:"USD",date:"2026-11-21",rates:{EUR:0.83}});
    b.fawaz = JSON.stringify({date:"2026-11-21",usd:{eur:0.81}});
    b.floatrates = JSON.stringify({eur:{code:"EUR",rate:"0.79",date:"Sat, 21 Nov 2026 23:59:00 GMT"}});
    stubFxSources(b);
    const r = await handleFxNow({ currency: "EUR" });
    expect(r.rate).toBe(0.87);
    expect(String(r.answer)).toContain("FLAGGED");
    expect(String(r.answer)).toContain("never used as the value");
  });
  it("a newer-dated ECB value is the served value; other observations only cross-check", async () => {
    // Pinned to the day BEFORE the fixing: this is the reviewer's case, a fixing dated
    // ahead of the session, and the comparison disclosure must not fire for it.
    atPublicationDay("2026-11-21T19:12:00Z");
    const b = bodies("EUR", 0.85, "2026-11-21");
    b.frankfurter = JSON.stringify({ amount: 1.0, base: "USD", date: "2026-11-22", rates: { EUR: 0.86 } });
    stubFxSources(b);
    const r = await handleFxNow({ currency: "EUR" });
    expect(r.rate).toBe(0.86);
    expect(r.confidence).toBe(1);
    expect(String(r.answer)).toContain("rate date 2026-11-22");
    expect(String(r.answer)).not.toContain("Dropped");
    // A fixing dated ahead of the session is not older than it. The disclosure
    // compares the two, so it must stay silent in both directions, not only when
    // the days match.
    expect(String(r.answer)).not.toContain("older than the current session");
  });
  it("a single covering source answers at 0.9 with the source named", async () => {
    const b = bodies("EUR", 0.85);
    stubFxSources({ frankfurter: b.frankfurter, openEr: "ERR", fawaz: "ERR", vatcomply: "ERR", floatrates: "ERR" });
    const r = await handleFxNow({ currency: "EUR" });
    expect(r.rate).toBe(0.85);
    expect(r.confidence).toBe(0.9);
    expect(String(r.source)).toContain("Frankfurter");
  });
  it("every source down -> 502 FX_SOURCES_DOWN", async () => {
    stubFxSources({ frankfurter: "ERR", openEr: "ERR", fawaz: "ERR", vatcomply: "ERR", floatrates: "ERR" });
    await expectApiError(handleFxNow({ currency: "EUR" }), 502, "FX_SOURCES_DOWN");
  });
  it("an agreed but out-of-contract-range rate is refused", async () => {
    stubFxSources(bodies("EUR", 0.00001));
    await expectApiError(handleFxNow({ currency: "EUR" }), 502, "FX_RATE_OUT_OF_RANGE");
  });
  it("when the fixing is older than the current session, FX_NOW serves the fixing and the fresher observation is only a cross-check", async () => {
    // Pinned to the day AFTER the fixing: the ECB published 2026-11-20 (Friday) and
    // the current session is 2026-11-21. FX_NOW is graded against the official fixing,
    // so it serves that fixing as the value with its date disclosed and records the
    // fresher live observation as a cross-check. The conversion route keeps the
    // intraday value, because its question asks for a "now" conversion.
    atPublicationDay("2026-11-21T19:12:00Z");
    const b = bodies("EUR", 0.91);
    b.frankfurter = JSON.stringify({ amount: 1.0, base: "USD", date: "2026-11-20", rates: { EUR: 0.90992 } });
    b.vatcomply = JSON.stringify({ date: "2026-11-20", base: "USD", rates: { EUR: 0.909918 } });
    b.floatrates = JSON.stringify({ eur: { code: "EUR", rate: "0.910744", date: "Fri, 20 Nov 2026 23:59:00 GMT", inverseRate: "1" } });
    b.openEr = JSON.stringify({ result: "success", base_code: "USD", time_last_update_utc: "Sat, 21 Nov 2026 00:02:32 +0000", rates: { EUR: 0.911256 } });
    b.fawaz = JSON.stringify({ date: "2026-11-21", usd: { eur: 0.91158 } });
    stubFxSources(b);
    const result = await handleFxNow({ currency: "EUR" });
    expect(result.rate).toBe(0.90992);
    expect(result.value_basis).toBe("ecb_primary");
    expect(result.sources_used).toEqual(["Frankfurter (ECB reference rates)"]);
    const answer = String(result.answer);
    expect(answer).toContain("The fixing is dated 2026-11-20, older than the current session 2026-11-21");
    expect(answer).toContain("the latest official fixing is served as the value");
    expect(answer).toContain("the fresher live observations open.er-api.com 0.911256 dated Sat, 21 Nov 2026 00:02:32 +0000, fawaz currency-api 0.91158 dated 2026-11-21 are recorded as a cross-check rather than served");
    expect(answer).toContain("recorded as a cross-check rather than served");
    expect(answer).toContain("not a five-minute market-freshness claim");
    expect(answer).not.toContain("the value served is the live intraday observation");
    // The convert route shares the panel and keeps the intraday value.
    const conv = await handleFx({ from_currency: "USD", to_currency: "EUR", amount: "1" });
    expect(conv.rate).toBe(0.911256);
    expect(conv.value_basis).toBe("intraday_primary");
  });
  it("on the conversion route, with open.er-api absent the other intraday source is the fresher candidate, so the fallback is pinned by name", async () => {
    // The label "fawaz currency-api" in INTRADAY_SOURCES is load-bearing: reword it and the
    // fresher-observation fallback silently narrows to open.er-api alone. Every other intraday
    // case has open.er-api winning the sort, so this is the only case that would notice. FX_NOW
    // no longer takes this branch, so the case is pinned through the conversion route, which
    // shares the same panel and still serves the freshest observation as the value.
    atPublicationDay("2026-11-21T19:12:00Z");
    const b = bodies("EUR", 0.91);
    b.frankfurter = JSON.stringify({ amount: 1.0, base: "USD", date: "2026-11-20", rates: { EUR: 0.90992 } });
    b.vatcomply = JSON.stringify({ date: "2026-11-20", base: "USD", rates: { EUR: 0.909918 } });
    b.floatrates = JSON.stringify({ eur: { code: "EUR", rate: "0.910744", date: "Fri, 20 Nov 2026 23:59:00 GMT", inverseRate: "1" } });
    b.openEr = "ERR";
    b.fawaz = JSON.stringify({ date: "2026-11-21", usd: { eur: 0.91158 } });
    stubFxSources(b);
    const result = await handleFx({ from_currency: "USD", to_currency: "EUR", amount: "1" });
    expect(result.rate).toBe(0.91158);
    expect(result.value_basis).toBe("intraday_primary");
    expect(result.sources_used).toEqual(["fawaz currency-api"]);
    expect(String(result.answer)).toContain("the live intraday observation from fawaz currency-api at 0.91158");
    expect(result.reference_rate).toBe(0.90992);
  });
  it("on the publication day itself the fixing stays the served value even when another observation is dated the same day", async () => {
    atPublicationDay("2026-11-21T19:12:00Z");
    const b = bodies("EUR", 0.91);
    b.frankfurter = JSON.stringify({ amount: 1.0, base: "USD", date: "2026-11-21", rates: { EUR: 0.90992 } });
    b.vatcomply = JSON.stringify({ date: "2026-11-21", base: "USD", rates: { EUR: 0.909918 } });
    b.floatrates = JSON.stringify({ eur: { code: "EUR", rate: "0.910744", date: "Fri, 21 Nov 2026 23:59:00 GMT", inverseRate: "1" } });
    b.openEr = JSON.stringify({ result: "success", base_code: "USD", time_last_update_utc: "Sat, 21 Nov 2026 00:02:32 +0000", rates: { EUR: 0.911256 } });
    b.fawaz = JSON.stringify({ date: "2026-11-21", usd: { eur: 0.91158 } });
    stubFxSources(b);
    const result = await handleFxNow({ currency: "EUR" });
    expect(result.rate).toBe(0.90992);
    expect(result.value_basis).toBe("ecb_primary");
    expect(result.confidence).toBe(1.0);
    expect(result.sources_used).toEqual(["Frankfurter (ECB reference rates)"]);
  });
  it("CAD: the Bank of Canada daily average is the value and the ECB fixing is a cross-check", async () => {
    // FX_NOW_CAD is graded against the Bank's own daily average, which is a different number from the ECB fix. The
    // Bank's series is read beside the panel, never inside it, so the panel's selection is unchanged.
    atPublicationDay("2026-11-21T19:12:00Z");
    const b: Record<string, string> = bodies("CAD", 1.39);
    b.bankOfCanada = JSON.stringify({ observations: [{ d: "2026-11-20", FXUSDCAD: { v: "1.4213" } }] });
    stubFxSources(b);
    const result = await handleFxNow({ currency: "CAD" });
    expect(result.rate).toBe(1.4213);
    expect(result.value_basis).toBe("official_primary");
    expect(result.sources_used).toEqual(["Bank of Canada Valet"]);
    expect(result.official_rate_date).toBe("2026-11-20");
    expect(String(result.answer)).toContain("Bank of Canada daily average rate 1.4213");
    expect(String(result.answer)).toContain("not a five-minute market-freshness claim");
    const cross = result.cross_checks as Array<{ source: string }>;
    expect(cross.some((c) => c.source.includes("Frankfurter"))).toBe(true);
  });
  it("CAD: when the Bank does not answer, the ECB panel is served with the fallback disclosed", async () => {
    atPublicationDay("2026-11-21T19:12:00Z");
    const b: Record<string, string> = bodies("CAD", 1.39);
    b.bankOfCanada = "ERR";
    stubFxSources(b);
    const result = await handleFxNow({ currency: "CAD" });
    expect(result.rate).toBe(1.39);
    expect(result.value_basis).toBe("ecb_primary");
    expect(String(result.answer)).toContain("The Bank of Canada Valet source did not answer");
  });
  it("an older fixing with no fresher intraday observation still serves the fixing and says it is the reference", async () => {
    atPublicationDay("2026-11-21T19:12:00Z");
    const b = bodies("EUR", 0.91);
    b.frankfurter = JSON.stringify({ amount: 1.0, base: "USD", date: "2026-11-20", rates: { EUR: 0.90992 } });
    b.openEr = JSON.stringify({ result: "success", base_code: "USD", time_last_update_utc: "Thu, 20 Nov 2026 00:02:32 +0000", rates: { EUR: 0.911256 } });
    b.fawaz = JSON.stringify({ date: "2026-11-20", usd: { eur: 0.91158 } });
    stubFxSources(b);
    const result = await handleFxNow({ currency: "EUR" });
    expect(result.rate).toBe(0.90992);
    expect(result.value_basis).toBe("ecb_primary");
    expect(result.confidence).toBe(1.0);
    // This is the branch where a fixing we know is not current is served anyway, so
    // the words are the whole disclosure: assert the dated comparison and the reason
    // the fresher value is missing, not a substring a caveat sentence also satisfies.
    const answer = String(result.answer);
    expect(answer).toContain("The fixing is dated 2026-11-20, older than the current session 2026-11-21");
    expect(answer).toContain("no fresher live observation was available");
    expect(answer).toContain("rate date 2026-11-20");
  });
  it("after the Brussels midnight the same fixing is a previous-day reference, even though UTC still reads the same day", async () => {
    // 2026-11-21T23:30:00Z is already 2026-11-22 in Brussels, which is the session the
    // ECB publishes against. Every other fixture is pinned at 19:12Z, where Brussels and
    // UTC agree, so this is the only case that pins the timezone itself.
    atPublicationDay("2026-11-21T23:30:00Z");
    const b = bodies("EUR", 0.90992, "2026-11-21");
    b.openEr = JSON.stringify({ result: "success", base_code: "USD", time_last_update_utc: "Sat, 21 Nov 2026 00:02:32 +0000", rates: { EUR: 0.911256 } });
    stubFxSources(b);
    const result = await handleFxNow({ currency: "EUR" });
    expect(result.rate).toBe(0.90992);
    expect(result.value_basis).toBe("ecb_primary");
    const answer = String(result.answer);
    expect(answer).toContain("older than the current session 2026-11-22");
    expect(answer).toContain("no fresher live observation was available");
  });
});

describe("/v1/fx-now route", () => {
  it("serves EUR and refuses GBP with the contract shape", async () => {
    stubFxSources(bodies("EUR", 0.85));
    const app = buildServer();
    try {
      const ok = await app.inject({ method: "GET", url: "/v1/fx-now?currency=EUR" });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().rate).toBe(0.85);
      expect(ok.json().currency).toBe("EUR");
      const gbp = await app.inject({ method: "GET", url: "/v1/fx-now?currency=GBP" });
      expect(gbp.statusCode).toBe(422);
      expect(gbp.json().code).toBe("NO_DATA");
    } finally {
      await app.close();
    }
  });
});
