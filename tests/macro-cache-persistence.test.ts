// BRIEF 22 — MACRO_ECONOMIC source cache persistence across a restart.
// Offline only: every upstream body here is a SYNTHETIC string. No live call.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/macro-cache-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); vi.doUnmock("../src/core/storage"); vi.resetModules(); });

import { macroObservation, resetMacroSourceCacheForTests } from "../src/handlers/macroSourceCache";
import { getMacroCacheRow, saveMacroCacheRow } from "../src/core/db";

const URL = "https://api.worldbank.org/v2/country/EG/indicator/NY.GDP.MKTP.CD?format=json&per_page=100";
const BODY = 'SYNTHETIC upstream body: [{"page":1},{"value":42}]';
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HOUR = 60 * 60_000;

const ok = () => vi.stubGlobal("fetch", async () => new Response(BODY, { status: 200 }));
const down = () => vi.stubGlobal("fetch", async () => { throw new Error("synthetic upstream outage"); });

describe("a restart does not erase the stale-fallback doctrine", () => {
  it("serves a stored row younger than 24h when the upstream fails, flagged stale", async () => {
    saveMacroCacheRow(URL, BODY, ago(1 * HOUR));
    resetMacroSourceCacheForTests(); // the restart: memory is empty, the table is not
    down();
    const obs = await macroObservation(URL, Date.now() + 5_000, () => true);
    expect(obs.body).toBe(BODY);
    expect(obs.stale).toBe(true);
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

  it("an invalid body is served but never becomes a stored observation", async () => {
    resetMacroSourceCacheForTests();
    saveMacroCacheRow(URL, BODY, ago(2 * HOUR));
    vi.stubGlobal("fetch", async () => new Response("SYNTHETIC invalid body", { status: 200 }));
    const obs = await macroObservation(URL, Date.now() + 5_000, () => false);
    expect(obs.body).toBe("SYNTHETIC invalid body");
    expect(getMacroCacheRow(URL)?.body).toBe(BODY);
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
