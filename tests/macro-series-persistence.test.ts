// BRIEF 24 — MACRO series persistence across an indicator_fetch failure.
// Offline only: the upstream body is the recorded World Bank fixture
// (tests/fixtures/macro-series, provenance in PROVENANCE.json). The only
// derived bodies are the null-value variant built from that fixture in-test.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const scratch = mkdtempSync("/tmp/macro-series-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

import { handleMacro, macroSeriesKey, resetMacroCachesForTests } from "../src/handlers/macroEconomic";
import { resetMacroSourceCacheForTests } from "../src/handlers/macroSourceCache";
import { getMacroCacheRow, saveMacroCacheRow } from "../src/core/db";
import {expectSourceUnavailable} from './macro-unmeasured';

const raw = readFileSync("tests/fixtures/macro-series/NE.TRD.GNFS.ZS-observation.json", "utf8");
const catalog = JSON.stringify([{}, [{ id: "USA", iso2Code: "US", name: "United States", region: { value: "North America" } }]]);
const LATEST = macroSeriesKey("USA", "NE.TRD.GNFS.ZS");
const YEAR_2022 = macroSeriesKey("USA", "NE.TRD.GNFS.ZS", 2022);
const HOUR = 60 * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const live = () => vi.stubGlobal("fetch", async (u: unknown) =>
  new Response(String(u).includes("/indicator/") ? raw : catalog));
const down = () => vi.stubGlobal("fetch", async (u: unknown) => {
  if (String(u).includes("/indicator/")) throw new Error("synthetic upstream outage");
  return new Response(catalog);
});

describe("the last observation is kept per country, series and selector", () => {
  it("a successful latest observation is stored under the latest key only", async () => {
    resetMacroCachesForTests();
    live();
    const out = await handleMacro({ indicator: "trade", country: "US" });
    expect(out.verdict).toBe("verified");
    expect(getMacroCacheRow(LATEST)?.body).toBe(raw);
    expect(getMacroCacheRow(YEAR_2022)).toBeNull();
  });

  it("a successful explicit-year observation is stored under that year's key only", async () => {
    resetMacroCachesForTests();
    live();
    await handleMacro({ indicator: "trade", country: "US", year: "2022" });
    expect(getMacroCacheRow(YEAR_2022)?.body).toBe(raw);
    expect(getMacroCacheRow(LATEST)).toBeNull();
  });

  it("a no-data answer never becomes the fallback observation", async () => {
    resetMacroCachesForTests();
    const empty = JSON.parse(raw);
    empty[1][0].value = null;
    vi.stubGlobal("fetch", async (u: unknown) =>
      new Response(String(u).includes("/indicator/") ? JSON.stringify(empty) : catalog));
    const out = await handleMacro({ indicator: "trade", country: "US", year: "2022" });
    expect(out.verdict).toBe("no_data");
    expect(getMacroCacheRow(YEAR_2022)).toBeNull();
  });
});

describe("an indicator_fetch failure may serve the stored observation for its own selector", () => {
  it("a stored latest body serves a latest request and is disclosed as stale", async () => {
    resetMacroCachesForTests();
    saveMacroCacheRow(LATEST, raw, ago(1 * HOUR));
    resetMacroSourceCacheForTests(); // the restart: memory empty, table still there
    down();
    const stale = await handleMacro({ indicator: "trade", country: "US" });
    expect(stale.stale).toBe(true);
    expect(stale.verdict).toBe("stale");
    expect(stale.year).toBe(2022);
    expect(stale.year_resolution).toBe("persisted_observation");
    expect(stale.data_as_of).toBeTruthy();
    expect(stale.answer).toContain("STALE cached World Bank observation for 2022");
    expect(stale.answer).toContain("not a fresh query");
  });

  it("a stored explicit-year body serves that year and is disclosed as stale", async () => {
    resetMacroCachesForTests();
    saveMacroCacheRow(YEAR_2022, raw, ago(1 * HOUR));
    resetMacroSourceCacheForTests();
    down();
    const stale = await handleMacro({ indicator: "trade", country: "US", year: "2022" });
    expect(stale.stale).toBe(true);
    expect(stale.year).toBe(2022);
    expect(stale.year_resolution).toBe("requested_year");
    expect((stale.receipt as { fetched_at?: string }).fetched_at).toBeTruthy();
  });

  it("a stored latest body never answers an explicit-year request", async () => {
    resetMacroCachesForTests();
    saveMacroCacheRow(LATEST, raw, ago(1 * HOUR));
    resetMacroSourceCacheForTests();
    down();
    const out = await handleMacro({ indicator: "trade", country: "US", year: "2022" });
    expectSourceUnavailable(out);
    expect(out.stale).toBeNull();
  });

  it("a stored explicit-year body never answers a latest request", async () => {
    resetMacroCachesForTests();
    saveMacroCacheRow(YEAR_2022, raw, ago(1 * HOUR));
    resetMacroSourceCacheForTests();
    down();
    const out = await handleMacro({ indicator: "trade", country: "US" });
    expectSourceUnavailable(out);
    expect(out.stale).toBeNull();
  });

  it("no stored observation for the selector is an honest unmeasured answer", async () => {
    resetMacroCachesForTests();
    down();
    const out = await handleMacro({ indicator: "trade", country: "US", year: "2022" });
    expectSourceUnavailable(out);
    expect(out.year).toBe(2022);
    expect(getMacroCacheRow(YEAR_2022)).toBeNull();
  });

  it("a stored observation at or past 24h is not served", async () => {
    resetMacroCachesForTests();
    saveMacroCacheRow(YEAR_2022, raw, ago(25 * HOUR));
    resetMacroSourceCacheForTests();
    down();
    const out = await handleMacro({ indicator: "trade", country: "US", year: "2022" });
    expectSourceUnavailable(out);
    expect(out.stale).toBeNull();
  });

  it("the persisted serve logs a fixed label and no request values", async () => {
    resetMacroCachesForTests();
    saveMacroCacheRow(LATEST, raw, ago(1 * HOUR));
    resetMacroSourceCacheForTests();
    down();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await handleMacro({ indicator: "trade", country: "US" });
    const rows = info.mock.calls.map(c => String(c[0]));
    const served = rows.filter(r => r.includes("macro_series_persisted_serve"));
    expect(served).toHaveLength(1);
    expect(served[0]).toBe(JSON.stringify({ event: "macro_series_persisted_serve" }));
    expect(served[0]).not.toContain("US");
    expect(served[0]).not.toContain("2022");
    expect(served[0]).not.toContain("NE.TRD");
  });
});

describe("a stored body that holds no value for the requested year is not a value", () => {
  it("a null year in the stored body is answered unmeasured, never as no_data", async () => {
    resetMacroCachesForTests();
    // DERIVED from the recorded fixture: the same single row, dated 2021, value null.
    const nullYear = JSON.parse(raw);
    nullYear[1][0].date = "2021";
    nullYear[1][0].value = null;
    saveMacroCacheRow(macroSeriesKey("USA", "NE.TRD.GNFS.ZS", 2021), JSON.stringify(nullYear), ago(1 * HOUR));
    resetMacroSourceCacheForTests();
    down();
    const out = await handleMacro({ indicator: "trade", country: "US", year: "2021" });
    expectSourceUnavailable(out);
    expect(out.data_status).not.toBe("no_data");
  });
});
