// BRIEF 22 — MACRO_ECONOMIC source cache persistence across a restart.
// Offline only: every upstream body here is a SYNTHETIC string. No live call.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/macro-cache-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.doUnmock("../src/core/storage"); vi.resetModules(); });

import { macroObservation, resetMacroSourceCacheForTests } from "../src/handlers/macroSourceCache";
import { handleMacro, resetMacroCachesForTests } from "../src/handlers/macroEconomic";
import { getMacroCacheRow, saveMacroCacheRow } from "../src/core/db";
import {expectSourceUnavailable} from './macro-unmeasured';

const URL = "https://api.worldbank.org/v2/country/EG/indicator/NY.GDP.MKTP.CD?format=json&per_page=100";
const BODY = 'SYNTHETIC upstream body: [{"page":1},{"value":42}]';
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HOUR = 60 * 60_000;

const ok = () => vi.stubGlobal("fetch", async () => new Response(BODY, { status: 200 }));
const down = () => vi.stubGlobal("fetch", async () => { throw new Error("synthetic upstream outage"); });

describe("a restart does not erase the stale-fallback doctrine", () => {
  it("serves a stored row younger than 24h without waiting when the upstream fails, then flags stale", async () => {
    saveMacroCacheRow(URL, BODY, ago(1 * HOUR));
    resetMacroSourceCacheForTests(); // the restart: memory is empty, the table is not
    down();
    const obs = await macroObservation(URL, Date.now() + 5_000, () => true);
    expect(obs.body).toBe(BODY);
    expect(obs.stale).toBeUndefined();
    expect(obs.cacheAgeSeconds).toBeGreaterThanOrEqual(3_590);
    await new Promise((r) => setTimeout(r, 20));
    const next = await macroObservation(URL, Date.now() + 5_000, () => true);
    expect(next.body).toBe(BODY);
    expect(next.stale).toBe(true);
  });

  it("ignores and deletes a stored row at or past 24h, and fails as before", async () => {
    saveMacroCacheRow(URL, BODY, ago(25 * HOUR));
    resetMacroSourceCacheForTests();
    down();
    await expect(macroObservation(URL, Date.now() + 5_000, () => true)).rejects.toBeTruthy();
    expect(getMacroCacheRow(URL)).toBeNull();
  });

  it("a good validated body is upserted for the next process", async () => {
    resetMacroSourceCacheForTests();
    ok();
    const obs = await macroObservation(URL, Date.now() + 5_000, () => true);
    expect(obs.body).toBe(BODY);
    expect(obs.stale).toBeUndefined();
    const row = getMacroCacheRow(URL);
    expect(row?.body).toBe(BODY);
    expect(Date.now() - Date.parse(row!.fetched_at)).toBeLessThan(60_000);
  });

  it("a stored row that fails validation is deleted on hydrate, never served", async () => {
    resetMacroSourceCacheForTests();
    saveMacroCacheRow(URL, "SYNTHETIC row from an earlier build", ago(2 * HOUR));
    vi.stubGlobal("fetch", async () => new Response(BODY, { status: 200 }));
    const validate = (b: string) => b === BODY;
    const obs = await macroObservation(URL, Date.now() + 5_000, validate);
    expect(obs.body).toBe(BODY);
    expect(getMacroCacheRow(URL)?.body).toBe(BODY);
  });

  it("an invalid body never replaces a stored observation and the stored row keeps answering", async () => {
    resetMacroSourceCacheForTests();
    saveMacroCacheRow(URL, BODY, ago(2 * HOUR));
    vi.stubGlobal("fetch", async () => new Response("SYNTHETIC invalid body", { status: 200 }));
    // The stored body is valid; the synthetic upstream body is not.
    const validate = (b: string) => b === BODY;
    const obs = await macroObservation(URL, Date.now() + 5_000, validate);
    expect(obs.body).toBe(BODY);
    await new Promise((r) => setTimeout(r, 20));
    expect(getMacroCacheRow(URL)?.body).toBe(BODY);
    const again = await macroObservation(URL, Date.now() + 5_000, validate);
    expect(again.body).toBe(BODY);
    expect(again.stale).toBe(true);
  });
});

describe("cache persistence is best effort", () => {
  it("a store that throws on read and write never changes the response", async () => {
    vi.resetModules();
    vi.doMock("../src/core/storage", () => ({
      getMacroCache: async () => { throw new Error("synthetic read failure"); },
      saveMacroCache: async () => { throw new Error("synthetic write failure"); },
      deleteMacroCache: async () => { throw new Error("synthetic delete failure"); },
    }));
    const fresh = await import("../src/handlers/macroSourceCache");
    fresh.resetMacroSourceCacheForTests();
    ok();
    const obs = await fresh.macroObservation(URL, Date.now() + 5_000, () => true);
    expect(obs.body).toBe(BODY);
    expect(obs.stale).toBeUndefined();
  });
});

// SYNTHETIC catalog and observation bodies: shapes only, no live call.
const CATALOG_URL = "https://api.worldbank.org/v2/country?format=json&per_page=400";
const CATALOG = JSON.stringify([{ page: 1 }, [{ id: "EGY", iso2Code: "EG", name: "Egypt, Arab Rep.", region: { value: "Middle East" } }]]);
const INDICATOR = JSON.stringify([{ page: 1 }, [{ date: "2024", value: 5.2 }]]);

const routes = (catalog: "ok" | "down") => vi.stubGlobal("fetch", async (url: unknown) => {
  const u = String(url);
  if (u === CATALOG_URL) {
    if (catalog === "down") throw new Error("synthetic catalog outage");
    return new Response(CATALOG, { status: 200 });
  }
  return new Response(INDICATOR, { status: 200 });
});

describe("catalog: a stored body covers a live catalog outage", () => {
  it("serves a stored catalog younger than 24h, disclosed as catalog_stale", async () => {
    resetMacroCachesForTests();
    saveMacroCacheRow(CATALOG_URL, CATALOG, ago(1 * HOUR));
    routes("down");
    const out = (await handleMacro({ indicator: "gdp", country: "Egypt" })) as Record<string, any>;
    expect(out.catalog_stale).toBe(true);
    expect(out.country).toBe("Egypt, Arab Rep.");
    expect(out.value).toBe(5.2);
  });

  it("ignores a stored catalog past 24h and answers the outage unmeasured", async () => {
    resetMacroCachesForTests();
    saveMacroCacheRow(CATALOG_URL, CATALOG, ago(25 * HOUR));
    routes("down");
    const out = await handleMacro({ indicator: "gdp", country: "Egypt" });
    expectSourceUnavailable(out);
    expect(out.answer).toContain("catalog is unreachable");
    expect(out.country).toBeNull();
  });

  it("a live catalog success is unchanged and persists the body", async () => {
    resetMacroCachesForTests();
    routes("ok");
    const out = (await handleMacro({ indicator: "gdp", country: "Egypt" })) as Record<string, any>;
    expect(out.catalog_stale).toBeUndefined();
    expect(out.value).toBe(5.2);
    expect(getMacroCacheRow(CATALOG_URL)?.body).toBe(CATALOG);
  });
});

describe("catalog: stale provenance never leaks into a later live answer", () => {
  it("a stale serve, then TTL expiry and a live catalog, leaves catalog_stale undefined", async () => {
    resetMacroCachesForTests();
    saveMacroCacheRow(CATALOG_URL, CATALOG, ago(1 * HOUR));
    routes("down");
    const first = (await handleMacro({ indicator: "gdp", country: "Egypt" })) as Record<string, any>;
    expect(first.catalog_stale).toBe(true);
    // the 1h CATALOG_TTL_MS expires and the upstream comes back
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 2 * HOUR);
    routes("ok");
    const second = (await handleMacro({ indicator: "gdp", country: "Egypt" })) as Record<string, any>;
    expect(second.catalog_stale).toBeUndefined();
    expect(second.value).toBe(5.2);
  });
});
