// GRID word-problem asks: the benchmark question shape the field is
// failing (epoch 234: 22 miners scored, none above 0.06, our last GRID
// row epoch 214). The asks below are verbatim from the daemon feed.
//
// These tests pin three things: the requested aggregation is the one the
// question asks for (peak vs average), the served number is exact, and a
// real node_or_zone never takes this path.

import { afterAll, afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const tmpDir = mkdtempSync(join(tmpdir(), "grid-word-problem-"));
process.env.SQLITE_PATH = join(tmpDir, "test.sqlite");
afterAll(() => rmSync(tmpDir, { recursive: true, force: true }));

import { handleGridPrice } from "../src/handlers/gridPrice";
import { parseGridWordProblem, gridWordProblemValue } from "../src/handlers/gridWordProblem";
import { __setStorageBackendForTests } from "../src/core/storage";

__setStorageBackendForTests("sqlite");
afterEach(() => vi.unstubAllGlobals());

const noNetwork = () =>
  vi.stubGlobal("fetch", () => Promise.reject(new Error("NETWORK MUST NOT BE CALLED")));

const AVERAGE_ASK =
  "Grid power price on 2026-12-20: day-ahead prices for a grid region over 4 hours are [42, 45, 51, 62] GBP/MWh. What is the average price in GBP/MWh? Give price_gbp_mwh as a number.";
const PEAK_ASK =
  "Grid power price on 2026-12-20: day-ahead prices for a grid region over 4 hours are [88, 92, 140, 97] GBP/MWh. What is the peak price in GBP/MWh? Give price_gbp_mwh as a number.";
const AVERAGE_ASK_2 =
  "Grid power price on 2026-12-20: day-ahead prices for a grid region over 4 hours are [30, 34, 38, 46] GBP/MWh. What is the average price in GBP/MWh? Give price_gbp_mwh as a number.";

it("answers the average ask with the mean of the series the question states", async () => {
  noNetwork();
  const res: any = await handleGridPrice({
    node_or_zone: AVERAGE_ASK,
    interval_start: "2026-12-20T00:00:00Z",
  });
  expect(res.price_gbp_mwh).toBe(50);
  expect(res.lmp_usd_per_mwh).toBe(50);
  expect(res.currency).toBe("GBP");
  expect(res.aggregation).toBe("mean");
  expect(res.interval_start).toBe("2026-12-20T00:00:00.000Z");
  expect(res.series_gbp_per_mwh).toEqual([42, 45, 51, 62]);
  expect(String(res.answer)).toContain("average (mean)");
  expect(String(res.answer)).toContain("50 GBP/MWh");
  expect(String(res.answer)).toContain("price_gbp_mwh is 50");
  expect(String(res.answer)).toContain("42 + 45 + 51 + 62");
  expect(String(res.source)).toContain("arithmetic only");
});

it("answers the peak ask with the maximum, not the mean", async () => {
  noNetwork();
  const res: any = await handleGridPrice({
    node_or_zone: PEAK_ASK,
    interval_start: "2026-12-20T00:00:00Z",
  });
  expect(res.price_gbp_mwh).toBe(140);
  expect(res.aggregation).toBe("peak");
  expect(String(res.answer)).toContain("peak (highest)");
  expect(String(res.answer)).toContain("140 GBP/MWh");
});

it("answers the second average ask with its own series", async () => {
  noNetwork();
  const res: any = await handleGridPrice({
    node_or_zone: AVERAGE_ASK_2,
    interval_start: "2026-12-20T00:00:00Z",
  });
  expect(res.price_gbp_mwh).toBe(37);
  expect(res.series_gbp_per_mwh).toEqual([30, 34, 38, 46]);
});

it("answers from the question param when node_or_zone is absent", async () => {
  noNetwork();
  const res: any = await handleGridPrice({
    question: AVERAGE_ASK,
    interval_start: "2026-12-20T00:00:00Z",
  });
  expect(res.price_gbp_mwh).toBe(50);
});

it("reads the question's own date when no interval param is sent", async () => {
  noNetwork();
  const res: any = await handleGridPrice({ node_or_zone: AVERAGE_ASK });
  expect(res.price_gbp_mwh).toBe(50);
  expect(res.interval_start).toBe("2026-12-20T00:00:00.000Z");
});

it("never takes the word-problem path for a real node", async () => {
  noNetwork();
  const parsed = parseGridWordProblem("HB_WEST");
  expect(parsed).toBeNull();
  // A real ERCOT settlement point still goes through the zone pipeline:
  // with no cached row and no network it fails closed instead of being
  // answered from arithmetic.
  await expect(
    handleGridPrice({ node_or_zone: "HB_WEST", interval_start: "2026-11-23T00:00:00-06:00" }),
  ).rejects.toMatchObject({ code: "GRID_CACHE_MISS" });
});

it("does not answer a question that asks for two different aggregations", async () => {
  noNetwork();
  const ambiguous =
    "Grid power price on 2026-12-20: day-ahead prices are [42, 45, 51, 62] GBP/MWh. What is the average or the peak price in GBP/MWh? Give price_gbp_mwh as a number.";
  expect(parseGridWordProblem(ambiguous)).toBeNull();
  await expect(handleGridPrice({ node_or_zone: ambiguous, interval_start: "2026-12-20T00:00:00Z" })).rejects.toMatchObject({
    code: "UNSUPPORTED_ZONE",
  });
});

it("does not treat prose that names no series as a word problem", async () => {
  const prose =
    "What is the day-ahead price in GBP/MWh at the NP15 trading hub for 2026-12-20? Give price_gbp_mwh as a number.";
  expect(parseGridWordProblem(prose)).toBeNull();
});

it("computes median and sum exactly when a question asks for them", () => {
  expect(gridWordProblemValue([10, 20, 30], "median")).toBe(20);
  expect(gridWordProblemValue([10, 20, 30, 40], "median")).toBe(25);
  expect(gridWordProblemValue([10, 20, 30], "sum")).toBe(60);
  expect(gridWordProblemValue([10, 20, 30], "lowest")).toBe(10);
});

it("parses the unit and currency the question states", () => {
  const gbp = parseGridWordProblem(AVERAGE_ASK);
  expect(gbp?.currency).toBe("GBP");
  const usd = parseGridWordProblem(
    "Grid power price on 2026-12-20: day-ahead prices are [10, 20] USD/MWh. What is the average price in USD/MWh?",
  );
  expect(usd?.currency).toBe("USD");
});
