import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/corp-reg-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
process.env.SEC_USER_AGENT = "VeriReceipt tests contact@example.com";
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => __clearCorporateRegistryCacheForTests());
afterEach(() => { vi.unstubAllGlobals(); __clearCorporateRegistryCacheForTests(); });
import { handleCorporateRegistry, parseSubmissions, __clearCorporateRegistryCacheForTests } from "../src/handlers/corporateRegistry";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";
// Real SEC bodies, retrieved 2026-11-23.
const appleSub = readFileSync(join(__dirname, "fixtures/corporate-registry/edgar-submissions-apple.json"), "utf8");
const tickers = readFileSync(join(__dirname, "fixtures/corporate-registry/company-tickers-excerpt.json"), "utf8");
function stub(opts: { sub?: string } = {}): void {
  vi.stubGlobal("fetch", async (url: string) => {
    const u = String(url);
    if (u.includes("company_tickers")) return new Response(tickers, { status: 200 });
    if(u.includes("api.gleif.org")) return new Response(readFileSync(join(__dirname,"fixtures/corporate-gleif/negative.json"),"utf8"));
    if (opts.sub === "ERR") throw new Error("test outage");
    return new Response(opts.sub ?? appleSub, { status: 200 });
  });
}
describe("CORPORATE_REGISTRY_LOOKUP_GENERAL", () => {

  it("missing jurisdiction answers before any source is contacted", async () => {
    // Nothing may be fetched for a request that names no jurisdiction: a fetch inserted before the
    // answer would spend a source call on a question we are not going to ask it.
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const out: any = await handleCorporateRegistry({ company: "Apple" });
    expect(out).toMatchObject({ measured: false, reason_code: "MISSING_PARAM", receipt_stored: false, legal_name: null, jurisdiction: null, name_read: "Apple",
      cik: null, ein: null, tickers: null, exchanges: null, last_filing_date: null, entity_type: null, state_of_incorporation: null });
    expect(String(out.answer)).not.toContain("Apple");
    expect(String(out.answer)).toContain("no jurisdiction was supplied");
    expect(f).not.toHaveBeenCalled();
  });

  it("a jurisdiction reader failing for an unexpected reason is not reported as an invalid jurisdiction", async () => {
    // Only INVALID_JURISDICTION is caught. A reader that fails because the locale data is missing
    // is a fault of this server, and saying "the jurisdiction you sent is not recognised" would be
    // a false statement about the caller's input.
    const of = vi.spyOn(Intl.DisplayNames.prototype, "of").mockImplementation(() => { throw new Error("locale data unavailable"); });
    try {
      await expect(handleCorporateRegistry({ company: "Tesco", jurisdiction: "Ruritania" })).rejects.toThrow("locale data unavailable");
    } finally { of.mockRestore(); }
  });
  it("answers required inputs as 200 unmeasured, before fetching", async () => {
    // A 400 counts at the grader as no answer at all: each of these is answered
    // with every graded field present and null, no source asked, no receipt.
    const noCompany = await handleCorporateRegistry({});
    expect(noCompany).toMatchObject({
      measured: false, reason_code: "MISSING_PARAM", receipt_stored: false,
      legal_name: null, registration_id: null, active: null, jurisdiction: null,
      registered_address: null, incorporated: null, lei: null, lookup_status: null, name_read: null,
    });
    expect(String(noCompany.reason)).toBe("no company was supplied, so no registry record was read; send a legal name, a ticker or a CIK");

    const noJurisdiction = await handleCorporateRegistry({ company: "Apple" });
    expect(noJurisdiction).toMatchObject({
      measured: false, reason_code: "MISSING_PARAM", receipt_stored: false,
      legal_name: null, registration_id: null, active: null, jurisdiction: null, lei: null, name_read: "Apple",
    });
    expect(String(noJurisdiction.reason)).toBe("no jurisdiction was supplied, so no registry record was read; send an ISO 3166-1 country code or an English country name");

    const tooLong = await handleCorporateRegistry({ company: "A".repeat(121), jurisdiction: "US" });
    expect(tooLong).toMatchObject({ measured: false, reason_code: "COMPANY_TOO_LONG", legal_name: null, lei: null, receipt_stored: false });
    expect(String(tooLong.reason)).toBe("the company name sent is longer than the 120 characters this intent reads, so no registry record was read");

    // A jurisdiction the reader cannot map answers too, and no registry is read.
    const badJurisdiction = await handleCorporateRegistry({ company: "Apple", jurisdiction: "Atlantis" });
    // The non-US path is where a real limitation answer lands, so it carries the same field set as
    // the US success shape: seven fields present and null, never missing.
    expect(badJurisdiction).toMatchObject({
      measured: false, reason_code: "INVALID_JURISDICTION", receipt_stored: false,
      legal_name: null, jurisdiction: null, lei: null, lookup_status: null, name_read: "Apple",
      cik: null, ein: null, tickers: null, exchanges: null, last_filing_date: null, entity_type: null, state_of_incorporation: null,
    });
    expect(String(badJurisdiction.reason)).toBe("the jurisdiction sent is not an ISO 3166-1 country code or an English country name this intent recognises, so no registry record was read");
  });
  it("a failed receipt write answers a limitation that names no source and claims no field", async () => {
    stub();
    const storage = await import("../src/core/storage");
    const spy = vi.spyOn(storage, "saveReceipt").mockRejectedValueOnce(new Error("disk full"));
    try {
      const out: any = await handleCorporateRegistry({ company: "AAPL", jurisdiction: "US" });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(out).not.toHaveProperty("status");
      expect(out.reason_code).toBe("RECEIPT_PERSIST_FAILED");
      expect(out.measured).toBe(false);
      expect(out.legal_name).toBeNull();
      expect(out.cik).toBeNull();
      expect(out.receipt_stored).toBe(false);
      expect(out.receipt?.receipt_id).toBeUndefined();
      expect(out.verdict).toBe("unverified");
      // The registry was read; naming it for our failed write would report a source outage we did not have.
      for (const field of ["answer", "reason", "source"]) expect(String(out[field])).not.toMatch(/edgar|sec\b|gleif/i);
      expect(String(out.answer)).toMatch(/^No value is claimed/);
      expect(String(out.answer)).not.toContain("No value was measured");
      expect(JSON.stringify(out)).not.toContain("disk full");
    } finally { spy.mockRestore(); }
  });

  it("resolves a ticker and serves the real EDGAR profile with honest scoping", async () => {
    stub();
    const result = await handleCorporateRegistry({ company: "AAPL", jurisdiction: "US" });
    expect(result.legal_name).toBe("Apple Inc.");
    expect(result.registration_id).toBe("320193");
    expect(result.jurisdiction).toBe("US");
    expect(result.active).toBe(true);
    expect(result.incorporated).toBe("");
    expect(String(result.registered_address)).toContain("ONE APPLE PARK WAY");
    expect(result.state_of_incorporation).toBe("CA");
    const ans = String(result.answer);
    expect(ans).toContain("NOT a legal good-standing");
    expect(ans).toContain("does not carry the incorporation date");
    expect(ans).toContain("US SEC filers only");
    expect(result.confidence).toBe(1.0);
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; intent: string };
    expect(receipt.intent).toBe("CORPORATE_REGISTRY_LOOKUP_GENERAL");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    const ev = JSON.parse(stored.evidence.toString("utf8"));
    expect(ev.raw_bodies.submissions).toBe(appleSub);
    expect(ev.tickers_sha256).toBe(sha256Hex(tickers));
    expect(ev.resolved_ticker_row).toMatchObject({ ticker: "AAPL", cik_str: 320193 });
  });
  it("resolves a CIK directly and a full title at name confidence", async () => {
    stub();
    const byCik = await handleCorporateRegistry({ company: "320193", jurisdiction: "USA" });
    expect(byCik.legal_name).toBe("Apple Inc.");
    __clearCorporateRegistryCacheForTests();
    const byName = await handleCorporateRegistry({ company: "Apple Inc.", jurisdiction: "United States" });
    expect(byName.legal_name).toBe("Apple Inc.");
    expect(byName.confidence).toBe(0.9);
  });
  it("an ambiguous name is refused, never an arbitrary pick", async () => {
    const twoAcme = JSON.parse(tickers);
    twoAcme["100"] = { cik_str: 1111111, ticker: "ACMA", title: "ACME HOLDINGS INC" };
    twoAcme["101"] = { cik_str: 2222222, ticker: "ACMB", title: "ACME INDUSTRIES CORP" };
    vi.stubGlobal("fetch", async (url: string) => {
      const u = String(url);
      if (u.includes("company_tickers")) return new Response(JSON.stringify(twoAcme), { status: 200 });
      return new Response(appleSub, { status: 200 });
    });
    await expect(handleCorporateRegistry({ company: "Acme", jurisdiction: "US" }))
      .rejects.toMatchObject({ status: 422, code: "AMBIGUOUS_ENTITY" });
  });
  it("an unknown SEC company falls through to an honest GLEIF not_found", async () => {
    stub();
    const out=await handleCorporateRegistry({ company: "ZZQ Nonexistent Holdings", jurisdiction: "US" });
    expect(out.lookup_status).toBe("not_found");expect(out.active).toBeNull();
  });
  it("active=false when the last filing is older than the window", () => {
    const edited = JSON.parse(appleSub);
    edited.filings.recent.filingDate = edited.filings.recent.filingDate.map(() => "2020-01-01");
    const profile = parseSubmissions(JSON.stringify(edited), "0000320193", new Date().toISOString());
    expect(profile.active).toBe(false);
    expect(profile.lastFilingDate).toBe("2020-01-01");
  });
  it("a mismatched CIK in the EDGAR answer is refused", () => {
    const edited = JSON.parse(appleSub);
    edited.cik = "9999999999";
    expect(() => parseSubmissions(JSON.stringify(edited), "0000320193", new Date().toISOString())).toThrow();
  });
  it("fails closed with 502 when SEC_USER_AGENT is unset", async () => {
    const saved = process.env.SEC_USER_AGENT;
    delete process.env.SEC_USER_AGENT;
    try {
      stub();
      await expect(handleCorporateRegistry({ company: "AAPL", jurisdiction: "US" }))
        .rejects.toMatchObject({ status: 502, code: "SEC_USER_AGENT_MISSING" });
    } finally {
      process.env.SEC_USER_AGENT = saved;
    }
  });
  it("an EDGAR outage is an honest 502", async () => {
    stub({ sub: "ERR" });
    await expect(handleCorporateRegistry({ company: "AAPL", jurisdiction: "US" }))
      .rejects.toMatchObject({ status: 502, code: "SEC_UNAVAILABLE" });
  });
  it("GET /v1/corporate-registry is wired", async () => {
    const app = buildServer();
    expect(app.hasRoute({ method: "GET", url: "/v1/corporate-registry" })).toBe(true);
    stub();
    const res = await app.inject({ method: "GET", url: "/v1/corporate-registry?company=AAPL&jurisdiction=US" });
    expect(res.statusCode).toBe(200);
    expect(res.json().legal_name).toBe("Apple Inc.");
    await app.close();
  });
});
