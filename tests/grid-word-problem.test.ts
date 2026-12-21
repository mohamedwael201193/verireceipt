// GRID word-problem asks: the benchmark question shape the field is
// failing (epoch 234: 22 miners scored, none above 0.06, our last GRID
// row epoch 214). The asks below are verbatim from the daemon feed.
//
// These tests pin five things, in the order the risk runs:
//   1. the parser cannot match a real settlement-point request, whether the
//      zone is the whole node_or_zone, sits in another parameter, or appears
//      anywhere in the body;
//   2. an absent or ambiguous aggregation word is never defaulted to mean;
//   3. the served number is the aggregation the question actually asks for,
//      exact, with the price and its unit leading the sentence;
//   4. no fetch happens on any word-problem case, and exactly one happens on
//      the real-zone control, so the counter is shown to work;
//   5. the unit contradiction is caught in both notations.

import { afterAll, afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const tmpDir = mkdtempSync(join(tmpdir(), "grid-word-problem-"));
process.env.SQLITE_PATH = join(tmpDir, "test.sqlite");
afterAll(() => rmSync(tmpDir, { recursive: true, force: true }));

import { handleGridPrice } from "../src/handlers/gridPrice";
import { parseGridWordProblem, gridWordProblemValue } from "../src/handlers/gridWordProblem";
import { SUPPORTED_ZONES } from "../src/jobs/gridIngester";
import { __setStorageBackendForTests } from "../src/core/storage";

__setStorageBackendForTests("sqlite");
afterEach(() => vi.unstubAllGlobals());

/** A fetch that fails the test if it is called, and counts the calls so a
 *  test can assert the count directly. */
const noNetwork = () => {
  const spy = vi.fn(() => Promise.reject(new Error("NETWORK MUST NOT BE CALLED")));
  vi.stubGlobal("fetch", spy);
  return spy;
};

const AVERAGE_ASK =
  "Grid power price on 2026-12-20: day-ahead prices for a grid region over 4 hours are [42, 45, 51, 62] GBP/MWh. What is the average price in GBP/MWh? Give price_gbp_mwh as a number.";
const PEAK_ASK =
  "Grid power price on 2026-12-20: day-ahead prices for a grid region over 4 hours are [88, 92, 140, 97] GBP/MWh. What is the peak price in GBP/MWh? Give price_gbp_mwh as a number.";
const AVERAGE_ASK_2 =
  "Grid power price on 2026-12-20: day-ahead prices for a grid region over 4 hours are [30, 34, 38, 46] GBP/MWh. What is the average price in GBP/MWh? Give price_gbp_mwh as a number.";

// ---------------------------------------------------------------------------
// 1. The parser cannot swallow a real settlement-point request.
// ---------------------------------------------------------------------------

it("never parses any supported zone identifier as a word problem", () => {
  const keys = Object.keys(SUPPORTED_ZONES);
  expect(keys.length).toBeGreaterThan(10);
  for (const key of keys) {
    expect(parseGridWordProblem(key), key).toBeNull();
    expect(parseGridWordProblem(key.toLowerCase()), key).toBeNull();
  }
});

it("a real zone in node_or_zone wins over a word problem in another param", async () => {
  const fetchSpy = noNetwork();
  // The series and the question are in `question`; node_or_zone names a real
  // settlement point. The explicit node must go down the zone path and fail
  // closed on an uncached historical hour, never be answered as arithmetic.
  await expect(
    handleGridPrice({
      node_or_zone: "HB_WEST",
      interval_start: "2026-12-20T00:00:00Z",
      question: AVERAGE_ASK,
    }),
  ).resolves.toMatchObject({ reason_code: "GRID_CACHE_MISS", lmp_usd_per_mwh: null, measured: false });
  // Exactly one fetch: the zone path still tries the network, so a zero here
  // would mean the counter (or the path) had stopped working.
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});

it("a zone-shaped string carrying numbers and a unit still is not a word problem", async () => {
  noNetwork();
  // No question sentence: this is a node spelling with numbers attached, not
  // a question, so it falls through to the zone pipeline and is refused.
  const notAQuestion = "TH_NP15_GEN-APND [42, 45, 51, 62] GBP/MWh 2026-12-20";
  expect(parseGridWordProblem(notAQuestion)).toBeNull();
  await expect(
    handleGridPrice({ node_or_zone: notAQuestion, interval_start: "2026-12-20T00:00:00Z" }),
  ).rejects.toMatchObject({ status: 422, code: "UNSUPPORTED_ZONE" });
});

it("refuses a zone named anywhere in the body, not only as the whole value", async () => {
  noNetwork();
  const captures = [
    "HB_WEST day-ahead price report [88, 92] GBP/MWh. What is the peak?",
    "HB_WEST price cap [88, 92] GBP/MWh applies. What is the average?",
    "Grid power price for HB_WEST on 2026-12-20: [88, 92] GBP/MWh. What is the average?",
    "hb_west day-ahead prices [88, 92] GBP/MWh. What is the average price?",
  ];
  for (const capture of captures) {
    expect(parseGridWordProblem(capture), capture).toBeNull();
    await expect(
      handleGridPrice({ node_or_zone: capture, interval_start: "2026-12-20T00:00:00Z" }),
      capture,
    ).rejects.toMatchObject({ status: 422, code: "UNSUPPORTED_ZONE" });
  }
});

// ---------------------------------------------------------------------------
// 2. No default aggregation.
// ---------------------------------------------------------------------------

it("does not answer when the question names no aggregation", async () => {
  noNetwork();
  const noAggregation =
    "Grid power price on 2026-12-20: day-ahead prices are [42, 45, 51, 62] GBP/MWh. What is the price in GBP/MWh? Give price_gbp_mwh as a number.";
  expect(parseGridWordProblem(noAggregation)).toBeNull();
  await expect(
    handleGridPrice({ node_or_zone: noAggregation, interval_start: "2026-12-20T00:00:00Z" }),
  ).rejects.toMatchObject({ status: 422, code: "UNSUPPORTED_ZONE" });
});

it("does not answer when the question asks for two different aggregations", async () => {
  noNetwork();
  const ambiguous =
    "Grid power price on 2026-12-20: day-ahead prices are [42, 45, 51, 62] GBP/MWh. What is the average or the peak price in GBP/MWh? Give price_gbp_mwh as a number.";
  expect(parseGridWordProblem(ambiguous)).toBeNull();
  await expect(
    handleGridPrice({ node_or_zone: ambiguous, interval_start: "2026-12-20T00:00:00Z" }),
  ).rejects.toMatchObject({ status: 422, code: "UNSUPPORTED_ZONE" });
});

it("does not answer a series with no question sentence at all", () => {
  expect(parseGridWordProblem("Grid power price on 2026-12-20: [42, 45, 51, 62] GBP/MWh.")).toBeNull();
});

it("refuses the reviewer's hours probe instead of pricing a list of hours", async () => {
  noNetwork();
  const hoursProbe =
    "Grid power price: HB_WEST over [1, 2, 3, 4] hours in GBP/MWh. What is the average price?";
  // The probe carries the price word (twice) and a zone name, so its refusal
  // comes from the adjacency and zone bindings, never from the price word.
  expect(/prices?/i.test(hoursProbe)).toBe(true);
  expect(parseGridWordProblem(hoursProbe)).toBeNull();
  await expect(
    handleGridPrice({ node_or_zone: hoursProbe, interval_start: "2026-12-20T00:00:00Z" }),
  ).rejects.toMatchObject({ status: 422, code: "UNSUPPORTED_ZONE" });
  const res: any = await handleGridPrice({ node_or_zone: hoursProbe });
  expect(res.reason_code).toBe("MISSING_PARAM");
  expect(res.lmp_usd_per_mwh).toBeNull();
  expect(res.verdict).toBe("unverified");
  expect(res.price_gbp_mwh).toBeUndefined();
});

it("refuses a probe whose first bracket is not the priced series", async () => {
  noNetwork();
  const zonesProbe = "zones [1, 2] in GBP/MWh, prices are [88, 92]. What is the peak price?";
  expect(/prices?/i.test(zonesProbe)).toBe(true);
  expect(parseGridWordProblem(zonesProbe)).toBeNull();
  await expect(
    handleGridPrice({ node_or_zone: zonesProbe, interval_start: "2026-12-20T00:00:00Z" }),
  ).rejects.toMatchObject({ status: 422, code: "UNSUPPORTED_ZONE" });
  const res: any = await handleGridPrice({ node_or_zone: zonesProbe });
  expect(res.reason_code).toBe("MISSING_PARAM");
  expect(res.lmp_usd_per_mwh).toBeNull();
});

// ---------------------------------------------------------------------------
// 3. The right aggregation, exact, led by the price and its unit.
// ---------------------------------------------------------------------------

it("answers the average ask with the mean of the series the question states", async () => {
  const fetchSpy = noNetwork();
  const res: any = await handleGridPrice({
    node_or_zone: AVERAGE_ASK,
    interval_start: "2026-12-20T00:00:00Z",
  });
  expect(fetchSpy).toHaveBeenCalledTimes(0);
  expect(res.price_gbp_mwh).toBe(50);
  expect(res.lmp_usd_per_mwh).toBe(50);
  expect(res.currency).toBe("GBP");
  expect(res.aggregation).toBe("mean");
  expect(res.interval_start).toBe("2026-12-20T00:00:00.000Z");
  expect(res.series_gbp_per_mwh).toEqual([42, 45, 51, 62]);
  // The sentence leads with the price and its unit.
  expect(String(res.answer).startsWith("£50.00 per MWh")).toBe(true);
  expect(String(res.answer)).toContain("average (mean)");
  expect(String(res.answer)).toContain("day-ahead prices the question states");
  expect(res.market).toBe("day-ahead");
  expect(String(res.answer)).toContain("price_gbp_mwh is 50");
  expect(String(res.answer)).toContain("42 + 45 + 51 + 62");
  // The field-naming explanation is present and explicit.
  expect(String(res.answer)).toContain("lmp_usd_per_mwh carries this same number");
  expect(String(res.answer)).toContain("no currency conversion was applied or implied");
  expect(String(res.source)).toContain("arithmetic only");
});

it("answers the peak ask with the maximum, not the mean", async () => {
  const fetchSpy = noNetwork();
  const res: any = await handleGridPrice({
    node_or_zone: PEAK_ASK,
    interval_start: "2026-12-20T00:00:00Z",
  });
  expect(fetchSpy).toHaveBeenCalledTimes(0);
  expect(res.price_gbp_mwh).toBe(140);
  expect(res.aggregation).toBe("peak");
  expect(String(res.answer).startsWith("£140.00 per MWh")).toBe(true);
  expect(String(res.answer)).toContain("peak (highest)");
});

it("answers the second average ask with its own series", async () => {
  const fetchSpy = noNetwork();
  const res: any = await handleGridPrice({
    node_or_zone: AVERAGE_ASK_2,
    interval_start: "2026-12-20T00:00:00Z",
  });
  expect(fetchSpy).toHaveBeenCalledTimes(0);
  expect(res.price_gbp_mwh).toBe(37);
  expect(res.series_gbp_per_mwh).toEqual([30, 34, 38, 46]);
});

it("answers from the question param when node_or_zone is absent", async () => {
  const fetchSpy = noNetwork();
  const res: any = await handleGridPrice({
    question: AVERAGE_ASK,
    interval_start: "2026-12-20T00:00:00Z",
  });
  expect(fetchSpy).toHaveBeenCalledTimes(0);
  expect(res.price_gbp_mwh).toBe(50);
});

it("reads the question's own date when no interval param is sent", async () => {
  const fetchSpy = noNetwork();
  const res: any = await handleGridPrice({ node_or_zone: AVERAGE_ASK });
  expect(fetchSpy).toHaveBeenCalledTimes(0);
  expect(res.price_gbp_mwh).toBe(50);
  expect(res.interval_start).toBe("2026-12-20T00:00:00.000Z");
});

it("reads the price word from the series clause, not only the question", async () => {
  const fetchSpy = noNetwork();
  // "prices" sits in the series clause; the question only says "the average".
  const seriesClause =
    "Grid power price: the prices are [42, 45, 51, 62] GBP/MWh. What is the average?";
  const parsed = parseGridWordProblem(seriesClause);
  expect(parsed?.aggregation).toBe("mean");
  const res: any = await handleGridPrice({
    node_or_zone: seriesClause,
    interval_start: "2026-12-20T00:00:00Z",
  });
  expect(fetchSpy).toHaveBeenCalledTimes(0);
  expect(res.price_gbp_mwh).toBe(50);
});

it("reads the price word from the field name the ask requests", async () => {
  const fetchSpy = noNetwork();
  // "price_gbp_mwh" has an underscore after "price", which is a word
  // character: a \bprice\b test would refuse an ask that names its own field.
  const fieldNameOnly =
    "Grid power price: the series is [42, 45, 51, 62] GBP/MWh. What is the average? Give price_gbp_mwh as a number.";
  const res: any = await handleGridPrice({
    node_or_zone: fieldNameOnly,
    interval_start: "2026-12-20T00:00:00Z",
  });
  expect(fetchSpy).toHaveBeenCalledTimes(0);
  expect(res.price_gbp_mwh).toBe(50);
});

// ---------------------------------------------------------------------------
// 5. Unit contradictions, in both notations.
// ---------------------------------------------------------------------------

it("refuses a unit contradiction written in symbols", async () => {
  noNetwork();
  const symbols =
    "Grid power price: day-ahead prices are [88, 92] USD/MWh. What is the average price in GBP/MWh?";
  expect(parseGridWordProblem(symbols)).toBeNull();
  await expect(
    handleGridPrice({ node_or_zone: symbols, interval_start: "2026-12-20T00:00:00Z" }),
  ).rejects.toMatchObject({ status: 422, code: "UNSUPPORTED_ZONE" });
});

it("refuses a unit contradiction written in words, not only in symbols", async () => {
  noNetwork();
  const words =
    "Grid power price: day-ahead prices are [42, 45, 51, 62] GBP/MWh. What is the average price in dollars per megawatt hour?";
  expect(parseGridWordProblem(words)).toBeNull();
  await expect(
    handleGridPrice({ node_or_zone: words, interval_start: "2026-12-20T00:00:00Z" }),
  ).rejects.toMatchObject({ status: 422, code: "UNSUPPORTED_ZONE" });
});

it("computes median, sum and lowest exactly when a question asks for them", () => {
  expect(gridWordProblemValue([10, 20, 30], "median")).toBe(20);
  expect(gridWordProblemValue([10, 20, 30, 40], "median")).toBe(25);
  expect(gridWordProblemValue([10, 20, 30], "sum")).toBe(60);
  expect(gridWordProblemValue([10, 20, 30], "lowest")).toBe(10);
});

it("parses the unit and currency the question states", () => {
  expect(parseGridWordProblem(AVERAGE_ASK)?.currency).toBe("GBP");
  const usd = parseGridWordProblem(
    "Grid power price on 2026-12-20: day-ahead prices are [10, 20] USD/MWh. What is the average price in USD/MWh?",
  );
  expect(usd?.currency).toBe("USD");
});
