// A2: the REGULATORY_FILING_MONITOR answer states the count once, names the requested form in that one sentence,
// agrees in number with the count, and never doubles the period after a legal name.
// Unit level for the composer, one recorded-payload level for the assembled answer.
import { afterEach, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { filingReason, withoutTrailingPeriod, handleFilings, __seedTickersCacheForTests, __clearTickersCacheForTests } from "../src/handlers/filings";
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); __clearTickersCacheForTests(); });

const row = (form: string, date: string, n: number) => ({ form, filing_date: date, accession: `0000320193-26-${String(n).padStart(6, "0")}` }) as any;

it.each([
  ["Apple Inc.", "Apple Inc"],
  ["Example Corp.", "Example Corp"],
  ["Tesla, Inc.", "Tesla, Inc"],
  ["Apple Inc", "Apple Inc"],
  ["A.B.C.", "A.B.C"],
])("a legal name loses only its own trailing period: %s", (input, expected) => {
  expect(withoutTrailingPeriod(input)).toBe(expected);
});

it("one filing is a filing, not a filings", () => {
  const one = filingReason([row("10-Q", "2026-05-05", 1)], "AAPL", "2026", "10-Q").sentence;
  expect(one).toContain("has 1 matching SEC EDGAR filing for Form 10-Q");
  expect(one).not.toContain("1 matching SEC EDGAR filings");
});

it("two filings are filings, and the requested form is named in the count sentence", () => {
  const two = filingReason([row("10-Q", "2026-05-05", 1), row("10-Q", "2026-07-31", 2)], "AAPL", "2026", "10-Q").sentence;
  expect(two).toContain("has 2 matching SEC EDGAR filings for Form 10-Q");
});

it("the zero branch still says which form was asked about", () => {
  const zero = filingReason([], "AAPL", "2026", "10-Q").sentence;
  expect(zero).toContain("has 0 matching SEC EDGAR filings for Form 10-Q");
  expect(zero).toContain("no latest matching filing");
});

it("no form scope is added when the request did not name one", () => {
  const all = filingReason([row("10-K", "2026-02-01", 1), row("4", "2026-03-01", 2)], "AAPL", "2026").sentence;
  expect(all).toContain("has 2 matching SEC EDGAR filings (by type: 10-K: 1, 4: 1)");
  expect(all).not.toContain("for Form");
});

it("the assembled answer states the count once, names the form once, and doubles no period", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-24T04:00:00Z"));
  vi.stubEnv("SEC_USER_AGENT", "recorded-body-replay-no-network");
  __seedTickersCacheForTests({ "0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." } } as any);
  const raw = readFileSync(join(__dirname, "fixtures/corporate-registry/edgar-submissions-apple.json"), "utf8");
  const deps = { fetchImpl: vi.fn(async () => new Response(raw)), saveReceiptImpl: vi.fn(async () => {}) };
  const out: any = await handleFilings({ entity: "AAPL", period: "2026", form_type: "10-Q" }, deps as any);
  const ans = String(out.answer);
  expect(ans).not.toContain("..");
  expect(ans).not.toMatch(/Found \d+ /);
  expect(ans.match(/matching SEC EDGAR/g) ?? []).toHaveLength(1);
  // The requested form is named in the count sentence; the latest-filing clause may name it again, which is a fact
  // about the filings, not a repeated count.
  expect(ans).toMatch(new RegExp(`has ${out.filing_count} matching SEC EDGAR filings? for Form 10-Q`));
});
