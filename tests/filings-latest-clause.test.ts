// 2026-12-21, reviewer's defect: in latest mode an answer carried filing_count 1 and, in the same breath, "Only the
// first 1 are listed; the count of 12 covers all of them." Both numbers were right and the sentence joined them as if
// they were the same kind of quantity. The rule now: the clause fires only when the count exceeds what was returned,
// and it NAMES WHAT ITS NUMBER COUNTS. Two provenances, two sentences, because they are not interchangeable:
//   - the count came from the whole form history -> "The record holds N filings of this form; the most recent is shown."
//   - the count came from the recent submissions page -> the page is named, and the word record never appears, because
//     the page is a page: for an any-form latest ask that count is 1000, the size of the page, not Apple's filing count.
// Each guard below names the shape that fails when it is removed; the mutations are in the commit body.
import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handleFilings, __seedTickersCacheForTests, __clearTickersCacheForTests } from "../src/handlers/filings";

const RAW = readFileSync(join(__dirname, "fixtures/corporate-registry/edgar-submissions-apple.json"), "utf8");
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); __clearTickersCacheForTests(); });
function setup(body: string = RAW) {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-24T04:00:00Z"));
  vi.stubEnv("SEC_USER_AGENT", "recorded-body-replay-no-network");
  __seedTickersCacheForTests({ "0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." } });
  const fetchImpl = vi.fn(async () => new Response(body));
  return { fetchImpl, saveReceiptImpl: vi.fn(async () => { }) };
}
/** A valid EDGAR history page (1,278 rows, 1994-01-26..2015-10-05, matching the fixture's declared index) carrying
 *  `count` S-11 rows, so a form that exists ONLY in the history is found there and the record read is complete. */
function historyPageWith(count: number): string {
  const N = 1278, t0 = Date.parse("1994-01-26T00:00:00Z"), t1 = Date.parse("2015-10-05T00:00:00Z");
  const dates = Array.from({ length: N }, (_, i) => new Date(t0 + Math.round((t1 - t0) * (i / (N - 1)))).toISOString().slice(0, 10));
  const forms = Array.from({ length: N }, () => "10-K");
  const accessions = Array.from({ length: N }, (_, i) => `0000320193-04-${String(i).padStart(6, "0")}`);
  for (let k = 0; k < count; k++) {
    const i = 640 + k;
    forms[i] = "S-11";
    accessions[i] = `0000320193-10-00000${k + 1}`;
    dates[i] = `2010-03-0${k + 1}`;
  }
  return JSON.stringify({ accessionNumber: accessions, filingDate: dates, reportDate: dates, form: forms, primaryDocument: dates.map(() => "x.htm"), primaryDocDescription: dates.map(() => "") });
}
const withHistory = (count: number) => {
  const deps = setup();
  const page = historyPageWith(count);
  deps.fetchImpl.mockImplementation(async (url: string) => String(url).includes("submissions-001.json") ? new Response(page) : new Response(RAW));
  return deps;
};

it("latest 10-K: the count came from the submissions page, and the sentence names the page, not the record", async () => {
  const r: any = await handleFilings({ entity: "AAPL", period: "the latest 10-K" }, setup());
  expect(r.filing_count).toBe(1);
  expect(r.answer).not.toContain("Only the first 1");
  expect(r.answer).toMatch(/The most recent is chosen from the \d+ entries on the submissions page; older filings are not counted here\./);
  expect(r.answer).not.toContain("record holds"); // the page is a page: calling its count the record's would be false
});

it("any-form latest: the page is named and the word record never appears, because 1000 is the page size", async () => {
  const r: any = await handleFilings({ entity: "AAPL", period: "the latest filing" }, setup());
  expect(r.filing_count).toBe(1);
  expect(r.answer).toContain("filing of any form");
  expect(r.answer).toMatch(/chosen from the \d+ entries on the submissions page/);
  expect(r.answer).not.toContain("record holds");
  expect(r.answer).not.toContain("Only the first");
});

it("a count read from the whole form history names the record, and the pick is still the newest", async () => {
  const r: any = await handleFilings({ entity: "AAPL", period: "the latest S-11" }, withHistory(2));
  expect(r.filing_count).toBe(1);
  expect(r.latest_filing).toMatchObject({ filing_date: "2010-03-02", accession: "0000320193-10-000002" });
  expect(r.answer).toContain("The record holds 2 filings of this form; the most recent is shown.");
});

it("the clause does NOT fire when the count equals what was returned: a one-filing record says nothing extra", async () => {
  const body = JSON.parse(RAW);
  const rec = body.filings.recent;
  const i = rec.form.findIndex((f: string) => f === "10-K");
  for (const k of Object.keys(rec)) if (Array.isArray(rec[k])) rec[k] = [rec[k][i]];
  body.filings.files = [];
  const r: any = await handleFilings({ entity: "AAPL", period: "the latest 10-K" }, setup(JSON.stringify(body)));
  expect(r.filing_count).toBe(1);
  expect(r.answer).not.toContain("record holds");
  expect(r.answer).not.toContain("entries on the submissions page");
  expect(r.answer).not.toContain("Only the first");
});

it("the tie disclosure survives untouched: two filings on one date still say so", async () => {
  const body = JSON.parse(RAW);
  const rec = body.filings.recent;
  rec.filingDate[98] = rec.filingDate[10];
  rec.accessionNumber[98] = "0000320193-26-000099";
  const r: any = await handleFilings({ entity: "AAPL", period: "the latest 10-K" }, setup(JSON.stringify(body)));
  expect(r.latest_filing.accession).toBe("0000320193-26-000099");
  expect(r.answer).toContain("2 filings share that date, so the later accession is shown");
  expect(r.answer).toMatch(/chosen from the \d+ entries on the submissions page/);
});

it("a measured zero is unchanged by any of this: no count clause, and the absence sentence stands", async () => {
  const deps = setup();
  deps.fetchImpl.mockImplementation(async (url: string) => String(url).includes("submissions-001.json") ? new Response(historyPageWith(0)) : new Response(RAW));
  const r: any = await handleFilings({ entity: "AAPL", period: "the latest S-11" }, deps);
  expect(r.filing_count).toBe(0);
  expect(r.answer).toContain("read successfully and holds none");
  expect(r.answer).not.toContain("record holds");
  expect(r.answer).not.toContain("Only the first");
});

it("the non-latest truncation sentence is untouched: 1000 listed of a larger count still says both numbers", async () => {
  const body = JSON.parse(RAW);
  const rec = body.filings.recent;
  const one = rec.form.findIndex((f: string) => f === "10-K");
  const rows = Object.fromEntries(Object.keys(rec).filter(k => Array.isArray(rec[k])).map(k => [k, rec[k][one]]));
  // Unique accessions, or the handler's own dedupe collapses 1001 copies into one and the test measures nothing.
  for (const k of Object.keys(rows)) rec[k] = Array.from({ length: 1001 }, (_, j) => k === "accessionNumber" ? `${String(rows[k]).slice(0, -6)}${String(j).padStart(6, "0")}` : rows[k]);
  body.filings.files = [];
  const r: any = await handleFilings({ entity: "AAPL", period: "2026" }, setup(JSON.stringify(body)));
  expect(r.filing_count).toBe(1001);
  expect(r.answer).toContain("Only the first 1000 are listed; the count of 1001 covers all of them.");
});
