import { afterAll, afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/macro-sticky-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
import { handleMacro, resetMacroCachesForTests } from "../src/handlers/macroEconomic";
import { saveMacroCacheRow } from "../src/core/db";
const CATALOG_URL = "https://api.worldbank.org/v2/country?format=json&per_page=400";
const CATALOG = JSON.stringify([{ page: 1 }, [{ id: "EGY", iso2Code: "EG", name: "Egypt, Arab Rep.", region: { value: "Middle East" } }]]);
const INDICATOR = JSON.stringify([{ page: 1 }, [{ date: "2024", value: 5.2 }]]);
const routes = (catalog: "ok" | "down") => vi.stubGlobal("fetch", async (url: unknown) => {
  const u = String(url);
  if (u === CATALOG_URL) { if (catalog === "down") throw new Error("outage"); return new Response(CATALOG, { status: 200 }); }
  return new Response(INDICATOR, { status: 200 });
});
it("stale serve then live recovery an hour later must not keep catalog_stale", async () => {
  resetMacroCachesForTests();
  saveMacroCacheRow(CATALOG_URL, CATALOG, new Date(Date.now() - 3600_000).toISOString());
  routes("down");
  const first = (await handleMacro({ indicator: "gdp", country: "Egypt" })) as Record<string, any>;
  expect(first.catalog_stale).toBe(true);
  vi.useFakeTimers();
  vi.setSystemTime(Date.now() + 2 * 3600_000); // catalogCache TTL (1h) expired
  routes("ok");
  const second = (await handleMacro({ indicator: "gdp", country: "Egypt" })) as Record<string, any>;
  console.log("SECOND catalog_stale:", second.catalog_stale, "value:", second.value);
  expect(second.catalog_stale).toBeUndefined();
});
