// 2026-12-20: "latest / most recent" is an ORDERING, not a judgement call: the most recently FILED filing of the
// named form, or of any form when none is named. The anchor is named in the sentence - filing date AND accession -
// so a judge can check which filing was picked without asking. Three of seven REGULATORY_FILING_MONITOR asks on
// 591eb68 were refused with INVALID_PERIOD on exactly this shape.
import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handleFilings, isLatestPeriodRequest, __seedTickersCacheForTests, __clearTickersCacheForTests } from "../src/handlers/filings";

const RAW = readFileSync(join(__dirname, "fixtures/corporate-registry/edgar-submissions-apple.json"), "utf8");
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); __clearTickersCacheForTests(); });
function setup(body: string = RAW) {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-24T04:00:00Z"));
  vi.stubEnv("SEC_USER_AGENT", "recorded-body-replay-no-network");
  __seedTickersCacheForTests({ "0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." } });
  const fetchImpl = vi.fn(async () => new Response(body));
  return { fetchImpl, saveReceiptImpl: vi.fn(async () => { }) };
}


/** An EDGAR history page matching the fixture's declared index entry: 1,278 rows from 1994-01-26 to 2015-10-05.
 *  The page is validated against that index (row count and date range), so a toy page would fail closed - which is
 *  the behaviour under test elsewhere and must not be faked here. */
function olderPageWith(form: string | null): string {
  const N = 1278;
  const first = "1994-01-26", last = "2015-10-05";
  const dayMs = 86400000;
  const t0 = Date.parse(first + "T00:00:00Z"), t1 = Date.parse(last + "T00:00:00Z");
  const dates = Array.from({ length: N }, (_, i) => new Date(t0 + Math.round((t1 - t0) * (i / (N - 1)))).toISOString().slice(0, 10));
  const forms = Array.from({ length: N }, () => "10-K");
  const accessions = Array.from({ length: N }, (_, i) => `0000320193-04-${String(i).padStart(6, "0")}`);
  if (form) { forms[640] = form; accessions[640] = "0000320193-10-000001"; dates[640] = "2010-03-01"; }
  return JSON.stringify({ accessionNumber: accessions, filingDate: dates, reportDate: dates, form: forms, primaryDocument: dates.map(() => "x.htm"), primaryDocDescription: dates.map(() => "") });
}
it("'the latest 10-K' answers the newest 10-K and names the date and the accession", async () => {
  const deps = setup();
  const r: any = await handleFilings({ entity: "AAPL", period: "the latest 10-K" }, deps);
  expect(r.filing_count).toBe(1);
  expect(r.latest_filing).toMatchObject({ filing_date: "2026-11-03", accession: "0000320193-26-000026" });
  expect(r.answer).toContain("filed 2026-11-03, accession 0000320193-26-000026");
  expect(r.answer).toContain("Selected as the newest by filing date");
});

it("'the most recent 10-K' is the same ask", async () => {
  const r: any = await handleFilings({ entity: "AAPL", period: "the most recent 10-K" }, setup());
  expect(r.filing_count).toBe(1);
  expect(r.latest_filing.accession).toBe("0000320193-26-000026");
});

it("with no form named it takes the newest filing of any form, and the sentence says so", async () => {
  const r: any = await handleFilings({ entity: "AAPL", period: "the latest filing" }, setup());
  expect(r.filing_count).toBe(1);
  expect(r.answer).toContain("filing of any form");
  expect(r.answer).toMatch(/accession \d{10}-\d{2}-\d{6}/);
});

it("a form with no filing anywhere in the record is a MEASURED ZERO, after the older pages are read", async () => {
  // The recent page holds no S-11 AND the payload declares older pages, so the answer may only claim absence once the
  // whole record was read. The older page here holds no S-11 either.
  const deps = setup();
  const page = olderPageWith(null);
  deps.fetchImpl.mockImplementation(async (url: string) =>
    String(url).includes("submissions-001.json") ? new Response(page) : new Response(RAW));
  const r: any = await handleFilings({ entity: "AAPL", period: "the latest S-11" }, deps);
  expect(r.filing_count).toBe(0);
  expect(r.answer).toContain("S-11");
  expect(r.answer).toContain("read successfully and holds none");
  expect(deps.fetchImpl.mock.calls.length).toBeGreaterThan(1); // the older page WAS read before claiming absence
});

it("a form that exists only in the older pages is found, not reported absent", async () => {
  // This is the case the reviewer caught: the recent page is a page, not the record. An S-11 from 2016 exists only in
  // the history file, so the answer must be that filing, not "holds none".
  const deps = setup();
  const page = olderPageWith("S-11");
  deps.fetchImpl.mockImplementation(async (url: string) =>
    String(url).includes("submissions-001.json") ? new Response(page) : new Response(RAW));
  const r: any = await handleFilings({ entity: "AAPL", period: "the latest S-11" }, deps);
  expect(r.filing_count).toBe(1);
  expect(r.latest_filing).toMatchObject({ filing_date: "2010-03-01", accession: "0000320193-10-000001" });
  expect(r.answer).toContain("accession 0000320193-10-000001");
});

it("an upstream failure is NOT a measurement of absence: it never reads as 'none'", async () => {
  // The completeness licence only covers a query that succeeded. A read we could not complete is answered as an
  // unmeasured limitation (the handler's existing rule), and it must never carry a count of zero or the
  // "holds none" sentence, because that would turn a failure to ask into a claim about the entity.
  const deps = setup();
  deps.fetchImpl.mockImplementation(async () => { throw new Error("fetch failed"); });
  const r: any = await handleFilings({ entity: "AAPL", period: "the latest 10-K" }, deps).catch((e) => e);
  if (r && typeof r === "object" && "filing_count" in r) {
    expect(r.filing_count).not.toBe(0);
    expect(String(r.answer)).not.toContain("holds none");
  } else {
    expect(r.status ?? 0).toBeGreaterThanOrEqual(400);
  }
});

it("a tie on filing date takes the later accession, and the sentence says so", async () => {
  const body = JSON.parse(RAW);
  const rec = body.filings.recent;
  // Make the second 10-K share the first one's date, with a LATER accession: the tie rule has to pick it.
  rec.filingDate[98] = rec.filingDate[10];
  rec.accessionNumber[98] = "0000320193-26-000099";
  const r: any = await handleFilings({ entity: "AAPL", period: "the latest 10-K" }, setup(JSON.stringify(body)));
  expect(r.filing_count).toBe(1);
  expect(r.latest_filing.accession).toBe("0000320193-26-000099");
  expect(r.answer).toContain("2 filings share that date");
});

it("a latest ask spends ONE read when the recent page answers", async () => {
  const latestDeps = setup();
  await handleFilings({ entity: "AAPL", period: "the latest 10-K" }, latestDeps);
  const latestReads = latestDeps.fetchImpl.mock.calls.length;
  const windowDeps = setup();
  await handleFilings({ entity: "AAPL", period: "2016" }, windowDeps); // a period that reaches past the recent list
  const windowReads = windowDeps.fetchImpl.mock.calls.length;
  expect(latestReads).toBe(1);
  expect(windowReads).toBeGreaterThan(latestReads);
});

// 04:18Z 21 Dec, reviewer's defect: latest mode used to EAT A NAMED PERIOD. "the latest 2023 10-K" refused
// INVALID_PERIOD before the branch, and taking latest mode there answered the 2026-11-03 filing while the asker
// asked about 2023 - a confident answer to a different question, which is worse than the refusal. The rule now: strip
// the latest phrase first, and if a year, a quarter token or a month survives it, this is NOT a latest ask.
async function refusalFor(period: string): Promise<any> {
  const deps = setup();
  return handleFilings({ entity: "AAPL", period }, deps).then(() => null, (e) => e);
}

it("'the latest 2023 10-K' does NOT answer the 2026 filing: the named year wins, and it refuses as it did before", async () => {
  const err = await refusalFor("the latest 2023 10-K");
  expect(err).not.toBeNull();
  expect(err.code).toBe("INVALID_PERIOD");
  expect(err.status).toBe(400);
  expect(String(err.message)).toContain("latest 2023");
  expect(String(err.message)).not.toContain("2026-11-03");
});

it("'the most recent 2019 10-K' does NOT answer the 2026 filing", async () => {
  const err = await refusalFor("the most recent 2019 10-K");
  expect(err).not.toBeNull();
  expect(err.code).toBe("INVALID_PERIOD");
  expect(String(err.message)).not.toContain("2026-11-03");
});

it("'latest quarter' no longer answers a filing of any form", async () => {
  const err = await refusalFor("latest quarter");
  expect(err).not.toBeNull();
  expect(err.code).toBe("INVALID_PERIOD");
  expect(String(err.message)).not.toContain("filed 2026");
});

it("the residue test names what it drops: a year, a quarter token or a month survives, a form does not", () => {
  // "the latest 10-K" leaves "the 10-K": a form is not a period, so latest mode still applies.
  expect(isLatestPeriodRequest("the latest 10-K")).toBe(true);
  expect(isLatestPeriodRequest("the latest filing")).toBe(true);
  expect(isLatestPeriodRequest("the most recent 10-Q")).toBe(true);
  // A year, a quarter/half token, or a month left behind means a period was asked for.
  expect(isLatestPeriodRequest("the latest 2023 10-K")).toBe(false);
  expect(isLatestPeriodRequest("the most recent 2019 10-K")).toBe(false);
  expect(isLatestPeriodRequest("latest quarter")).toBe(false);
  expect(isLatestPeriodRequest("latest Q3 10-K")).toBe(false);
  expect(isLatestPeriodRequest("latest March 10-K")).toBe(false);
  expect(isLatestPeriodRequest("latest H1 filing")).toBe(false);
  // And the phrase itself is still required.
  expect(isLatestPeriodRequest("2023 10-K")).toBe(false);
});
