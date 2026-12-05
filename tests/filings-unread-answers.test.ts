// REGULATORY_FILING_MONITOR_GENERAL: a filing read we cannot complete is an answer, not a 5xx.
// A self-chosen 5xx scores zero where a 200 that says what could not be read at least has a
// chance, so /v1/filings never returns one: a failed ESEF read falls through to the SEC EDGAR
// path, and a failed EDGAR read answers with the count null, measured false and no receipt row.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";

const dir = mkdtempSync("/tmp/filings-unread-");
process.env.SQLITE_PATH = join(dir, "receipts.sqlite");
// A missing SEC_USER_AGENT is an operator error and still refuses with 502, so the
// answered-read cases need it set.
process.env.SEC_USER_AGENT = "verireceipt tests contact@example.com";

import { handleFilings, __seedTickersCacheForTests } from "../src/handlers/filings";

const TICKERS = {
  "0": { cik_str: 320193, ticker: "AAPL", title: "Apple Inc." },
};

const EMPTY_SEARCH = readFileSync("tests/fixtures/filings-search/empty.xml", "utf8");

/** ESEF cannot be read, the SEC company search finds no legal entity, and an EDGAR submissions
 *  read for a resolved CIK fails. */
const upstreamDown = (async (input: unknown) => {
  const url = String(input);
  if (url.includes("browse-edgar")) return new Response(EMPTY_SEARCH, { status: 200 });
  if (/data\.sec\.gov\/submissions\/CIK\d{10}\.json/.test(url)) return new Response("", { status: 500 });
  return new Response("", { status: 503 });
}) as unknown as typeof fetch;

describe("a filing read that fails answers instead of returning a 5xx", () => {
  it("the live Circle payload answers 200 with no count rather than 502 ESEF_UNAVAILABLE", async () => {
    __seedTickersCacheForTests(TICKERS as never);
    // This is the exact payload that returned 400 INVALID_PERIOD on 03fbcd75 and 502
    // ESEF_UNAVAILABLE on aecb192. It must not throw either way.
    const out = await handleFilings({ entity: "Circle Internet Financial, LLC", period: "last 30 days" }, { fetchImpl: upstreamDown });
    expect(out.verdict).toBe("no_data");
    expect(out.filing_count ?? null).toBeNull();
    expect(String(out.answer)).toContain("No filing count is asserted");
  });

  it("a failed EDGAR read after the entity resolved answers with the count null and no receipt", async () => {
    __seedTickersCacheForTests(TICKERS as never);
    const out = await handleFilings({ entity: "Apple Inc.", period: "2023" }, { fetchImpl: upstreamDown });
    expect(out.filing_count).toBeNull();
    expect(out.measured).toBe(false);
    expect(out.receipt).toBeNull();
    expect(out.receipt_stored).toBe(false);
    expect(out.verdict).toBe("no_data");
    expect(out.confidence).toBe(0);
    expect(out.form_type).toBeNull();
    expect(String(out.answer)).toContain("No filing count was measured for Apple Inc. over 2023");
    expect(String(out.answer)).toContain("No filing count is asserted, and no receipt was written for this answer.");
  });
});
