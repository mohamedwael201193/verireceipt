import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/env-summary-routes-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
process.env.SEC_USER_AGENT = "VeriReceipt tests contact@example.com";
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => __clearCorporateRegistryCacheForTests());
afterEach(() => { vi.unstubAllGlobals(); __clearCorporateRegistryCacheForTests(); });

import { handleCorporateRegistry, __clearCorporateRegistryCacheForTests } from "../src/handlers/corporateRegistry";
import { handleFilings } from "../src/handlers/filings";
import { envelope, makeReceipt } from "../src/core/receipt";

const receipt = makeReceipt("ROUTE_TEST", "https://example.com/x", "{}", "unit");
const summaryOf = (answer: unknown, verdict: unknown) =>
  String(envelope("ROUTE_TEST", {}, receipt, { answer: String(answer), verdict: String(verdict), confidence: 1, source: "unit" }).summary);

const appleSub = readFileSync(join(__dirname, "fixtures/corporate-registry/edgar-submissions-apple.json"), "utf8");
const tickers = readFileSync(join(__dirname, "fixtures/corporate-registry/company-tickers-excerpt.json"), "utf8");

// The route's own answer, run through the envelope: this is the pair a judge reads, so the summary
// has to carry the substance the old cut threw away. These assertions use the handler's real output
// on real captured SEC bodies, not a string typed here.
describe("the summary keeps the substance on the two routes where the cut was visible", () => {
  it("corporate-registry: the summary names the registry, not just the legal name", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const u = String(url);
      if (u.includes("company_tickers")) return new Response(tickers, { status: 200 });
      if (u.includes("api.gleif.org")) return new Response(readFileSync(join(__dirname, "fixtures/corporate-gleif/negative.json"), "utf8"), { status: 200 });
      return new Response(appleSub, { status: 200 });
    });
    const out: any = await handleCorporateRegistry({ company: "Apple", jurisdiction: "US" });
    expect(String(out.answer)).toContain("SEC EDGAR registry");
    const summary = summaryOf(out.answer, out.verdict);
    expect(summary).toContain("SEC EDGAR registry");
    expect(summary).toContain("Apple Inc.");
  });

  it("filings: the summary keeps the matched legal name and the filing count", async () => {
    const rows: [string, string, string][] = [
      ["0000320193-23-000106", "2023-11-03", "10-K"],
      ["0000320193-23-000077", "2023-08-04", "10-Q"],
      ["0000320193-23-000064", "2023-05-05", "10-Q"],
    ];
    const recent = {
      accessionNumber: rows.map((r) => r[0]), filingDate: rows.map((r) => r[1]),
      form: rows.map((r) => r[2]), primaryDocument: rows.map((r) => `${r[0]}.htm`),
    };
    const f = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("company_tickers")) return new Response(tickers, { status: 200 });
      if (url.includes("federalregister.gov")) return new Response('{"count":0,"results":[]}', { status: 200 });
      if (url.includes("browse-edgar")) return new Response(readFileSync(join(__dirname, "fixtures/filings-search/empty.xml"), "utf8"), { status: 200 });
      if (/data\.sec\.gov\/submissions\/CIK(\d{10})\.json$/.test(url)) {
        return new Response(JSON.stringify({ cik: "320193", name: "Apple Inc.", filings: { recent, files: [] } }), { status: 200 });
      }
      throw new Error(`unexpected URL ${url}`);
    }) as unknown as typeof fetch;
    const out: any = await handleFilings({ entity: "AAPL", period: "2023" }, { fetchImpl: f });
    expect(out.filing_count).toBe(3);
    expect(String(out.answer)).toContain("Matched SEC legal name: Apple Inc.");
    const summary = summaryOf(out.answer, out.verdict);
    expect(summary).toContain("Matched SEC legal name: Apple Inc.");
    expect(summary).toContain("3");
  });
});
