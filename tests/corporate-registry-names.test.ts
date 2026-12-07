import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/gleif-names-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
import { companyNameVariants, handleGleifRegistry, resetGleifForTests } from "../src/handlers/gleifRegistry";
beforeEach(() => resetGleifForTests());
afterEach(() => { resetGleifForTests(); vi.unstubAllGlobals(); });
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const record = (name: string, jurisdiction: string, lei: string, registeredAs = "1234567") => ({
  attributes: { lei, entity: { legalName: { name }, jurisdiction, status: "ACTIVE", registeredAs,
    legalAddress: { addressLines: ["1 Main St"], city: "City", country: jurisdiction }, creationDate: "2011-01-01T00:00:00Z" } },
});
const page = (rows: unknown[]) => ({ data: rows, meta: { pagination: { total: rows.length, current_page: 1, per_page: rows.length } } });
function stubSearch(map: Record<string, unknown[]>): void {
  vi.stubGlobal("fetch", async (u: unknown) => {
    const name = decodeURIComponent(new URL(String(u)).searchParams.get("filter[entity.legalName]") ?? "");
    return new Response(JSON.stringify(page(map[name] ?? [])));
  });
}

it("reads the names a company string can mean, in order", () => {
  expect(companyNameVariants("Kraken (Payward, Inc.)")).toEqual(["Kraken (Payward, Inc.)", "Payward, Inc.", "Kraken", "Payward"]);
  expect(companyNameVariants("Circle Internet Financial, LLC")).toEqual(["Circle Internet Financial, LLC", "Circle Internet Financial"]);
  expect(companyNameVariants("Maersk A/S")).toEqual(["Maersk A/S", "Maersk"]);
});

it("the judge's parenthetical form reaches the one legal entity and discloses the name read", async () => {
  stubSearch({ "Payward, Inc.": [record("PAYWARD, INC.", "US", "5493001KJTIIGC8Y1R12")] });
  const out: any = await handleGleifRegistry("Kraken (Payward, Inc.)", "United States");
  expect(out.answer).toContain('Read "Kraken (Payward, Inc.)" as "PAYWARD, INC.". ');
  expect(out).toMatchObject({ legal_name: "PAYWARD, INC.", jurisdiction: "US", lei: "5493001KJTIIGC8Y1R12", active: true, lookup_status: "found", verdict: "verified" });
  expect(out).not.toHaveProperty("measured");
});

it("the judge's legal-suffix form reaches the entity with the suffix removed", async () => {
  stubSearch({ "Circle Internet Financial": [record("CIRCLE INTERNET FINANCIAL", "US", "5493001KJTIIGC8Y1R13")] });
  const out: any = await handleGleifRegistry("Circle Internet Financial, LLC", "United States");
  expect(out.answer).toContain('Read "Circle Internet Financial, LLC" as "CIRCLE INTERNET FINANCIAL". ');
  expect(out).toMatchObject({ legal_name: "CIRCLE INTERNET FINANCIAL", lei: "5493001KJTIIGC8Y1R13", verdict: "verified" });
});

it("two entities behind one name read answer the limitation with no value and no receipt", async () => {
  stubSearch({ "Payward, Inc.": [record("PAYWARD, INC.", "US", "5493001KJTIIGC8Y1R12"), record("PAYWARD, INC.", "US", "5493001KJTIIGC8Y1R14")] });
  const out: any = await handleGleifRegistry("Kraken (Payward, Inc.)", "United States");
  expect(out.answer).toBe('No value was measured: more than one registry entity in US has a name read from "Kraken (Payward, Inc.)", so no single entity was chosen. No result is claimed, and no receipt was written for this answer.');
  expect(out).toMatchObject({ measured: false, reason_code: "AMBIGUOUS_COMPANY", legal_name: null, registration_id: null, active: null, lei: null, lookup_status: null, receipt_stored: false, jurisdiction: "US", name_read: "Kraken (Payward, Inc.)", verdict: "unverified", confidence: 0 });
  expect(out.receipt.quorum_votes).toBeNull();
});

it("no match at all is still a plain not-found answer, never a refusal", async () => {
  stubSearch({});
  const out: any = await handleGleifRegistry("Kraken (Payward, Inc.)", "United States");
  expect(out.lookup_status).toBe("not_found");
  expect(String(out.answer)).toContain("does not prove nonexistence");
  expect(out).toMatchObject({ lei: null, registration_id: null, active: null });
});

const recordBody = (name: string, jurisdiction: string, lei: string) => ({
  data: { type: "lei-records", id: lei, attributes: { lei,
    entity: { legalName: { name }, jurisdiction, status: "ACTIVE", registeredAs: "5017249",
      legalAddress: { addressLines: ["C/O THE CORPORATION TRUST COMPANY"], city: "WILMINGTON", country: "US" }, creationDate: "2013-05-09T00:00:00Z" } } },
});

it("a name search too broad to settle falls back to the registry's own completions", async () => {
  vi.stubGlobal("fetch", async (u: unknown) => {
    const url = String(u);
    if (url.includes("fuzzycompletions")) {
      return new Response(JSON.stringify({ data: [
        { type: "fuzzycompletions", attributes: { value: "PAYWARD, INC." }, relationships: { "lei-records": { data: { id: "254900IE1ULEZR01BF54" } } } },
        { type: "fuzzycompletions", attributes: { value: "PAYWARD LTD." }, relationships: { "lei-records": { data: { id: "2549006IFILD1MBQXF43" } } } },
      ] }));
    }
    if (url.includes("/lei-records/254900IE1ULEZR01BF54")) return new Response(JSON.stringify(recordBody("PAYWARD, INC.", "US-DE", "254900IE1ULEZR01BF54")));
    // The plain name search: more rows than one page can settle.
    return new Response(JSON.stringify({ data: [record("KRAKEN", "US", "969500D0HW8ZG236AL34")], meta: { pagination: { total: 600, current_page: 1, per_page: 100 } } }));
  });
  const out: any = await handleGleifRegistry("Kraken (Payward, Inc.)", "United States");
  expect(out.answer).toContain('Read "Kraken (Payward, Inc.)" as "PAYWARD, INC.". ');
  expect(out).toMatchObject({ legal_name: "PAYWARD, INC.", lei: "254900IE1ULEZR01BF54", jurisdiction: "US", active: true, lookup_status: "found", verdict: "verified" });
}, 20000);

it("a registry jurisdiction subdivision belongs to its country", async () => {
  vi.stubGlobal("fetch", async (u: unknown) => {
    const url = String(u);
    if (url.includes("fuzzycompletions")) {
      return new Response(JSON.stringify({ data: [
        { type: "fuzzycompletions", attributes: { value: "PAYWARD, INC." }, relationships: { "lei-records": { data: { id: "254900IE1ULEZR01BF54" } } } },
      ] }));
    }
    if (url.includes("/lei-records/254900IE1ULEZR01BF54")) return new Response(JSON.stringify(recordBody("PAYWARD, INC.", "US-DE", "254900IE1ULEZR01BF54")));
    return new Response(JSON.stringify({ data: [record("KRAKEN", "US", "969500D0HW8ZG236AL34")], meta: { pagination: { total: 600, current_page: 1, per_page: 100 } } }));
  });
  const out: any = await handleGleifRegistry("Payward, Inc.", "US");
  expect(out).toMatchObject({ legal_name: "PAYWARD, INC.", jurisdiction: "US", lookup_status: "found" });
}, 20000);

it("two completion candidates that both confirm answer the ambiguity, never the first", async () => {
  vi.stubGlobal("fetch", async (u: unknown) => {
    const url = String(u);
    if (url.includes("fuzzycompletions")) {
      return new Response(JSON.stringify({ data: [
        { type: "fuzzycompletions", attributes: { value: "PAYWARD, INC." }, relationships: { "lei-records": { data: { id: "254900IE1ULEZR01BF54" } } } },
        { type: "fuzzycompletions", attributes: { value: "Payward, Inc" }, relationships: { "lei-records": { data: { id: "5493001KJTIIGC8Y1R14" } } } },
      ] }));
    }
    if (url.includes("/lei-records/254900IE1ULEZR01BF54")) return new Response(JSON.stringify(recordBody("PAYWARD, INC.", "US-DE", "254900IE1ULEZR01BF54")));
    if (url.includes("/lei-records/5493001KJTIIGC8Y1R14")) return new Response(JSON.stringify(recordBody("Payward, Inc", "US-WA", "5493001KJTIIGC8Y1R14")));
    return new Response(JSON.stringify({ data: [record("KRAKEN", "US", "969500D0HW8ZG236AL34")], meta: { pagination: { total: 600, current_page: 1, per_page: 100 } } }));
  });
  const out: any = await handleGleifRegistry("Payward, Inc.", "United States");
  expect(out.answer).toBe('No value was measured: more than one registry entity in US has a name read from "Payward, Inc.", so no single entity was chosen. No result is claimed, and no receipt was written for this answer.');
  expect(out).toMatchObject({ measured: false, reason_code: "AMBIGUOUS_COMPANY", lei: null, legal_name: null, lookup_status: null, receipt_stored: false });
  expect(out.receipt.quorum_votes).toBeNull();
}, 30000);

it("a same-name row in another country is skipped in the search and never served", async () => {
  stubSearch({ "Payward, Inc.": [record("PAYWARD, INC.", "GB", "5493001KJTIIGC8Y1R15")] });
  const out: any = await handleGleifRegistry("Payward, Inc.", "US");
  expect(out.lookup_status).toBe("not_found");
  expect(out.lei).toBeNull();
  expect(String(out.answer)).toContain("no single registry entity could be settled from that name");
}, 20000);

it("a completion candidate in another country is skipped and never served", async () => {
  vi.stubGlobal("fetch", async (u: unknown) => {
    const url = String(u);
    if (url.includes("fuzzycompletions")) {
      return new Response(JSON.stringify({ data: [
        { type: "fuzzycompletions", attributes: { value: "PAYWARD, INC." }, relationships: { "lei-records": { data: { id: "5493001KJTIIGC8Y1R15" } } } },
      ] }));
    }
    if (url.includes("/lei-records/5493001KJTIIGC8Y1R15")) return new Response(JSON.stringify(recordBody("PAYWARD, INC.", "GB", "5493001KJTIIGC8Y1R15")));
    return new Response(JSON.stringify({ data: [record("KRAKEN", "US", "969500D0HW8ZG236AL34")], meta: { pagination: { total: 600, current_page: 1, per_page: 100 } } }));
  });
  const out: any = await handleGleifRegistry("Payward, Inc.", "US");
  expect(out.lei).toBeNull();
  expect(out.lookup_status).toBeNull();
  expect(out.reason_code).toBe("AMBIGUOUS_COMPANY");
  expect(String(out.answer)).toContain("than one search can settle");
}, 30000);

it("a search reporting more rows than the cap answers the incomplete-page envelope", async () => {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (u: unknown) => { calls.push(String(u)); return new Response(JSON.stringify({ data: [record("KRAKEN", "US", "969500D0HW8ZG236AL34")], meta: { pagination: { total: 501, current_page: 1, per_page: 100 } } })); });
  const out: any = await handleGleifRegistry("Kraken Holdings Zq9", "US");
  expect(out.answer).toBe('No value was measured: the registry holds more rows matching the names read from "Kraken Holdings Zq9" in US than one search can settle, so no single entity was chosen. No result is claimed, and no receipt was written for this answer.');
  expect(out).toMatchObject({ measured: false, reason_code: "AMBIGUOUS_COMPANY", legal_name: null, lei: null, lookup_status: null, receipt_stored: false });
  expect(out.receipt.quorum_votes).toBeNull();
  // Over the cap we stop on the first page: no pagination is attempted on a search we will not settle.
  expect(calls.filter((c) => c.includes("page%5Bnumber%5D") || c.includes("page[number]"))).toHaveLength(0);
  expect(calls.filter((c) => c.includes("fuzzycompletions"))).toHaveLength(1);
}, 20000);

it("the legal suffix is stripped at most twice and at most four names are searched", async () => {
  expect(companyNameVariants("Alpha Beta Inc. LLC Ltd.")).toEqual(["Alpha Beta Inc. LLC Ltd.", "Alpha Beta Inc"]);
  const searched: string[] = [];
  vi.stubGlobal("fetch", async (u: unknown) => {
    const url = String(u);
    if (!url.includes("fuzzycompletions") && !url.includes("/lei-records/")) searched.push(new URL(url).searchParams.get("filter[entity.legalName]") ?? "");
    return new Response(JSON.stringify({ data: [], meta: { pagination: { total: 0, current_page: 1, per_page: 100 } } }));
  });
  await handleGleifRegistry("Alpha (Beta) Gamma Inc.", "GB");
  expect(searched.length).toBeLessThanOrEqual(4);
  expect(searched[0]).toBe("Alpha (Beta) Gamma Inc.");
}, 20000);

