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

const raw = readFileSync("tests/fixtures/macro-series/NE.TRD.GNFS.ZS-observation.json", "utf8");
const catalog = JSON.stringify([{}, [{ id: "USA", iso2Code: "US", name: "United States", region: { value: "North America" } }]]);
const KEY = macroSeriesKey("USA", "NE.TRD.GNFS.ZS");
const HOUR = 60 * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const live = () => vi.stubGlobal("fetch", async (u: unknown) =>
  new Response(String(u).includes("/indicator/") ? raw : catalog));
const down = () => vi.stubGlobal("fetch", async (u: unknown) => {
  if (String(u).includes("/indicator/")) throw new Error("synthetic upstream outage");
  return new Response(catalog);
});

describe("the last observation is kept per country and series", () => {
  it("a successful observation is stored under a selector-free key", async () => {
    resetMacroCachesForTests();
    live();
    const out = await handleMacro({ indicator: "trade", country: "US", year: "2022" });
    expect(out.verdict).toBe("verified");
    expect(getMacroCacheRow(KEY)?.body).toBe(raw);
  });

  it("a no-data answer never becomes the fallback observation", async () => {
    resetMacroCachesForTests();
    const empty = JSON.parse(raw);
    empty[1][0].value = null;
    vi.stubGlobal("fetch", async (u: unknown) =>
      new Response(String(u).includes("/indicator/") ? JSON.stringify(empty) : catalog));
    const out = await handleMacro({ indicator: "trade", country: "US", year: "2022" });
    expect(out.verdict).toBe("no_data");
    expect(getMacroCacheRow(KEY)).toBeNull();
  });
});

describe("an indicator_fetch failure may serve the stored observation", () => {
  it("a stored latest observation covers an explicit-year request and is disclosed as stale", async () => {
    resetMacroCachesForTests();
    live();
    const first = await handleMacro({ indicator: "trade", country: "US" });
    expect(first.year).toBe(2022);
    down();
    const stale = await handleMacro({ indicator: "trade", country: "US", year: "2022" });
    expect(stale.stale).toBe(true);
    expect(stale.verdict).toBe("stale");
    expect(stale.year).toBe(2022);
    expect(stale.data_as_of).toBe(first.data_as_of);
    expect((stale.receipt as { fetched_at?: string }).fetched_at).toBe((first.receipt as { fetched_at?: string }).fetched_at);
    expect(stale.answer).toContain("STALE cached World Bank observation for 2022");
    expect(stale.answer).toContain("not a fresh query");
  });

  it("a stored observation that does not cover the requested year is an honest 502", async () => {
    resetMacroCachesForTests();
    live();
    await handleMacro({ indicator: "trade", country: "US" }); // stores 2022
    down();
    await expect(handleMacro({ indicator: "trade", country: "US", year: "2021" }))
      .rejects.toMatchObject({ status: 502, code: "WORLD_BANK_UNAVAILABLE" });
  });

  it("no stored observation for the pair is an honest 502", async () => {
    resetMacroCachesForTests();
    down();
    await expect(handleMacro({ indicator: "trade", country: "US", year: "2022" }))
      .rejects.toMatchObject({ status: 502, code: "WORLD_BANK_UNAVAILABLE" });
    expect(getMacroCacheRow(KEY)).toBeNull();
  });

  it("a stored observation at or past 24h is not served", async () => {
    resetMacroCachesForTests();
    saveMacroCacheRow(KEY, raw, ago(25 * HOUR));
    resetMacroSourceCacheForTests(); // the restart: memory empty, table still there
    down();
    await expect(handleMacro({ indicator: "trade", country: "US", year: "2022" }))
      .rejects.toMatchObject({ status: 502, code: "WORLD_BANK_UNAVAILABLE" });
  });

  it("a stored observation inside 24h is served after a restart", async () => {
    resetMacroCachesForTests();
    saveMacroCacheRow(KEY, raw, ago(1 * HOUR));
    resetMacroSourceCacheForTests();
    down();
    const stale = await handleMacro({ indicator: "trade", country: "US", year: "2022" });
    expect(stale.stale).toBe(true);
    expect(stale.year).toBe(2022);
  });

  it("the persisted serve logs a fixed label and no request values", async () => {
    resetMacroCachesForTests();
    live();
    await handleMacro({ indicator: "trade", country: "US" });
    down();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await handleMacro({ indicator: "trade", country: "US", year: "2022" });
    const rows = info.mock.calls.map(c => String(c[0]));
    const served = rows.filter(r => r.includes("macro_series_persisted_serve"));
    expect(served).toHaveLength(1);
    expect(served[0]).toBe(JSON.stringify({ event: "macro_series_persisted_serve" }));
    expect(served[0]).not.toContain("US");
    expect(served[0]).not.toContain("2022");
    expect(served[0]).not.toContain("NE.TRD");
  });
});
