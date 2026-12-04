import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/vendor-vat-format-only-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
vi.mock("../src/handlers/sanctionsScreening", () => ({
  handleSanctionsScreen: vi.fn(async () => ({ matched: false, matches: [], lists: ["OFAC SDN", "UN Consolidated"], match_score: 0, receipt: { receipt_id: "fixture-subreceipt" } })),
}));
import { handleVendorVerify, deriveVatCountryByFormat } from "../src/handlers/vendorVerify";
import { answerDiagnostics, sanitizeAnswerClass } from "../src/core/answerClass";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";
import { resetGleifForTests } from "../src/handlers/gleifRegistry";

const FX = join(__dirname, "fixtures/vendor-verify");
// Real VIES REST captures from 2026-11-28 (ES valid, LU valid). Nothing here
// invents a real registration for a number we do not own.
const ES_VALID = readFileSync(join(FX, "vies-es-valid-20261128.json"), "utf8");
const LU_VALID = readFileSync(join(FX, "vies-lu-valid.json"), "utf8");
const GLEIF = readFileSync(join(__dirname, "fixtures/vendor-name/apple.json"), "utf8");

// Synthetic test double of the VIES REST response shape, NOT a real capture:
// used only so a derived-country lookup can be exercised without claiming any
// particular Swedish registration exists.
function syntheticVies(num: string, valid: boolean): string {
  return JSON.stringify({
    isValid: valid, requestDate: "2026-12-04T00:00:00.000Z", userError: valid ? "VALID" : "INVALID",
    name: "---", address: "---", requestIdentifier: "", originalVatNumber: num, vatNumber: num,
    viesApproximate: { name: "---", street: "---", postalCode: "---", city: "---", companyType: "---", matchName: 3, matchStreet: 3, matchPostalCode: 3, matchCity: 3, matchCompanyType: 3 },
  });
}

function stub(opts: { vies?: (u: string) => Response } = {}): string[] {
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    requested.push(u);
    if (u.includes("ec.europa.eu")) {
      if (opts.vies) return opts.vies(u);
      return new Response(u.includes("/LU/") ? LU_VALID : ES_VALID);
    }
    if (u.includes("api.gleif.org")) return new Response(GLEIF);
    throw new Error(`unexpected fetch ${u}`);
  });
  return requested;
}

const viesCalls = (requested: string[]) => requested.filter((u) => u.includes("ec.europa.eu"));

afterEach(() => { resetGleifForTests(); vi.unstubAllGlobals(); });

describe("deriveVatCountryByFormat", () => {
  it("derives the one member state whose published format the bare number matches", () => {
    expect(deriveVatCountryByFormat("123456789012")).toEqual({ cc: "SE", num: "123456789012", candidates: ["SE"] });
    expect(deriveVatCountryByFormat("a150-750.62")).toEqual({ cc: "ES", num: "A15075062", candidates: ["ES"] });
    expect(deriveVatCountryByFormat("123456789B12")).toEqual({ cc: "NL", num: "123456789B12", candidates: ["NL"] });
  });
  it("derives nothing when several published formats match", () => {
    // 9 digits fit ES, DE, PT, CZ and RO; 8 digits fit FI, DK, HU, CZ, LU and RO.
    expect(deriveVatCountryByFormat("123456789")).toBeNull();
    expect(deriveVatCountryByFormat("12345678")).toBeNull();
    expect(deriveVatCountryByFormat("12345678901")).toBeNull();
    expect(deriveVatCountryByFormat("1234567890123")).toBeNull();
  });
  it("never derives from a number too short to be any state's national VAT number", () => {
    // RO's published format spans 2-10 digits, so a short value matches RO alone.
    expect(deriveVatCountryByFormat("12")).toBeNull();
    expect(deriveVatCountryByFormat("12345")).toBeNull();
  });
});

describe("VENDOR_VERIFY_GENERAL with the country derived from the number's format", () => {
  it("runs the real VIES lookup for the derived state and says the format decided, not the vendor", async () => {
    const requested = stub({ vies: () => new Response(syntheticVies("123456789012", true)) });
    const out = await handleVendorVerify({ vendor: "Acme Widgets", vat_number: "123456789012" });
    expect(out.valid).toBe(true);
    expect(out.vat_number).toBe("SE123456789012");
    expect(out.vat_country_derived).toBe(true);
    expect(out.vat_country_basis).toBe("national number format matching exactly one VIES member state (SE)");
    expect(String(out.answer)).toContain("No country prefix was supplied; SE was inferred from the number's format alone, not from the vendor. VIES reply: valid.");
    expect(String(out.answer)).toContain("verifies the number only");
    expect(requested).toEqual(["https://ec.europa.eu/taxation_customs/vies/rest-api/ms/SE/vat/123456789012"]);
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", out).answerClass)
      .toEqual({ vat_has_country_prefix: false, vat_length_bucket: "normal", vat_derivation: "derived_by_format", vies_outcome: "valid" });
    expect(JSON.stringify(out)).not.toContain("vat_derivation");
  });
  it("receipts the format-only basis and the exact upstream body", async () => {
    const body = syntheticVies("123456789012", true);
    stub({ vies: () => new Response(body) });
    const out = await handleVendorVerify({ vendor: "Acme Widgets", vat_number: "123456789012" });
    const receipt = out.receipt as { receipt_id: string; raw_response_sha256: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    expect(String(stored.evidence)).toContain(JSON.stringify(body).slice(1, 60));
    const evidence = JSON.parse(String(stored.evidence)) as { vat_country_derivation: Record<string, unknown> };
    expect(evidence.vat_country_derivation).toEqual({
      derived: true, country: "SE", method: "format_only", candidates: ["SE"],
      basis: "national number format matching exactly one VIES member state (SE)",
    });
  });
  it("falls back to name-only research when the format-derived lookup fails, never a guess", async () => {
    let attempts = 0;
    stub({ vies: () => { attempts++; return new Response("service unavailable", { status: 503 }); } });
    const out = await handleVendorVerify({ vendor: "Acme Widgets", vat_number: "123456789012" });
    expect(attempts).toBe(3);
    expect(out.valid).toBeNull();
    expect(out.vat_number).toBe("123456789012");
    expect(out.verdict).toBe("no_data");
    expect(out.checks_completed).toEqual(["gleif", "sanctions"]);
    expect(String(out.answer)).toContain("a member state was derived from the number format alone, but the VIES lookup failed");
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", out).answerClass)
      .toMatchObject({ vat_derivation: "derived_by_format", vies_outcome: "unavailable" });
  });
  it("refuses a bare number when no vendor is supplied at all", async () => {
    const requested = stub();
    await expect(handleVendorVerify({ vat_number: "123456789012" })).rejects.toMatchObject({ status: 400, code: "INVALID_VAT" });
    expect(requested).toHaveLength(0);
  });
});

describe("VENDOR_VERIFY_GENERAL with a legal form no EU member state issues", () => {
  it("states what the legal form supports about the name, never a verdict about the number", async () => {
    const requested = stub();
    // 2 digits is below the 8-digit floor, so no member state can be probed:
    // the name-level statement is all that is left.
    const out = await handleVendorVerify({ vendor: "Gulf Trading FZE", vat_number: "12" });
    expect(out.verdict).toBe("not_an_eu_registered_form");
    expect(out.confidence).toBe(0.9);
    expect(out.valid).toBeNull();
    expect(out.vat_number).toBe("12");
    expect(out.checks_completed).toEqual(["gleif", "sanctions"]);
    expect(viesCalls(requested)).toHaveLength(0);
    expect(String(out.answer)).toContain("The stated legal form (FZE) is not one used by companies registered in an EU member state, so the name does not indicate an EU establishment");
    expect(String(out.answer)).toContain("the number has no country prefix and no VIES lookup was made, so EU VAT validity is unknown (valid:null)");
    expect(String(out.answer)).not.toContain("not an EU VAT number");
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", out).answerClass)
      .toEqual({ vat_has_country_prefix: false, vat_length_bucket: "short", vat_derivation: "no_suffix", vies_outcome: "name_only", verdict: "not_an_eu_registered_form" });
    const evidence = JSON.parse(String((await getReceiptEvidence((out.receipt as { receipt_id: string }).receipt_id)).evidence));
    expect(evidence.vat_number).toBe("12");
    expect(evidence.non_eu_legal_form).toBe("FZE");
    expect(evidence.vies_lookup_made).toBe(false);
    expect(evidence.valid).toBeNull();
  });
  it.each([["Northwind Holdings LLC", "LLC"], ["Contoso Inc.", "Inc."], ["Gulf Trading FZE", "FZE"]])(
    "%s gets the same name-level statement", async (vendor, form) => {
      const requested = stub();
      const out = await handleVendorVerify({ vendor, vat_number: "12" });
      expect(out.verdict).toBe("not_an_eu_registered_form");
      expect(out.valid).toBeNull();
      expect(viesCalls(requested)).toHaveLength(0);
      expect(String(out.answer)).toContain(`(${form}) is not one used by companies registered in an EU member state`);
    });
  it("does not claim Ltd, because EU states register companies as Ltd", async () => {
    const requested = stub();
    const out = await handleVendorVerify({ vendor: "Acme Widgets Ltd", vat_number: "12" });
    expect(out.verdict).toBe("no_data");
    expect(out.valid).toBeNull();
    expect(out.vat_number).toBe("12");
    expect(viesCalls(requested)).toHaveLength(0);
    expect(String(out.answer)).not.toContain("not an EU VAT number");
    expect(String(out.answer)).not.toContain("not one used by companies registered");
    expect(String(out.answer)).toContain("vat_number had no country prefix, so no VIES lookup was made");
  });
  it("still derives by format and lets VIES settle the number for a non-EU vendor", async () => {
    const requested = stub({ vies: () => new Response(syntheticVies("123456789012", true)) });
    const out = await handleVendorVerify({ vendor: "Acme LLC", vat_number: "123456789012" });
    expect(out.valid).toBe(true);
    expect(out.vat_number).toBe("SE123456789012");
    expect(viesCalls(requested)).toHaveLength(1);
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", out).answerClass).toMatchObject({ vat_derivation: "derived_by_format", vies_outcome: "valid" });
  });
  it("the FZE pair agrees: the prefixed number is settled by its prefix, the bare one by probing every state whose format fits it", async () => {
    const requested = stub();
    const prefixed = await handleVendorVerify({ vendor: "Gulf Trading FZE", vat_number: "LU26375245" });
    expect(prefixed.valid).toBe(true);
    const bare = await handleVendorVerify({ vendor: "Gulf Trading FZE", vat_number: "26375245" });
    // The default stub answers valid for every state, so the bare number is
    // recognised in more than one place and stays undecided rather than guessed.
    expect(bare.valid).toBeNull();
    expect(String(bare.answer)).toContain("more than one of the 6 states checked recognises the number");
    expect(String(bare.answer)).not.toContain("not an EU VAT number");
    expect(viesCalls(requested)).toHaveLength(7);
  });
});

describe("the format alone never overrides what the vendor said", () => {
  it("keeps a legal form that points at EU states ahead of a format-only match", async () => {
    const requested = stub();
    // 12 digits match only SE by format, but a GmbH is German or Austrian.
    const out = await handleVendorVerify({ vendor: "Foo GmbH", vat_number: "123456789012" });
    expect(out.verdict).toBe("no_data");
    expect(out.valid).toBeNull();
    expect(viesCalls(requested)).toHaveLength(0);
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", out).answerClass).toMatchObject({ vat_derivation: "format_mismatch" });
  });
  it("probes an ambiguous bare format instead of guessing a state", async () => {
    const requested = stub();
    const out = await handleVendorVerify({ vendor: "Acme Widgets", vat_number: "123456789" });
    expect(out.valid).toBeNull();
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", out).answerClass).toMatchObject({ vies_outcome: "name_only" });
    // DE, PT, CZ and RO: ES needs a letter at one end.
    expect(viesCalls(requested)).toHaveLength(4);
  });
  it("still refuses a bare number no state's format can be probed for", async () => {
    const requested = stub();
    const out = await handleVendorVerify({ vendor: "Acme Widgets", vat_number: "12" });
    expect(out.verdict).toBe("no_data");
    expect(out.valid).toBeNull();
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", out).answerClass).toMatchObject({ vat_derivation: "no_suffix" });
    expect(viesCalls(requested)).toHaveLength(0);
  });
  it("leaves a prefixed number exactly as before, even for a non-EU vendor", async () => {
    const requested = stub();
    const out = await handleVendorVerify({ vendor: "Gulf Trading FZE", vat_number: "LU26375245" });
    expect(out.valid).toBe(true);
    expect(out.vat_country_derived).toBeUndefined();
    expect(requested).toHaveLength(1);
    expect(requested[0]).toContain("/ms/LU/vat/26375245");
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", out).answerClass)
      .toEqual({ vat_has_country_prefix: true, vat_length_bucket: "normal", vies_outcome: "valid" });
  });
});

describe("the supplied VAT number is echoed on every name-only path", () => {
  it("echoes a bare number", async () => {
    stub();
    const out = await handleVendorVerify({ vendor: "Acme Widgets", vat_number: "26375245" });
    expect(out.vat_number).toBe("26375245");
    expect(out.valid).toBeNull();
  });
  it("echoes a malformed prefixed number", async () => {
    stub();
    const out = await handleVendorVerify({ vendor: "Acme Widgets", vat_number: "DE!@bad" });
    expect(out.vat_number).toBe("DE!@bad");
    expect(out.valid).toBeNull();
    expect(String(out.answer)).toContain("vat_number was malformed, so no VIES lookup was made");
  });
});

describe("the new derivation label is a closed label", () => {
  it("accepts derived_by_format and drops anything else", () => {
    expect(sanitizeAnswerClass("VENDOR_VERIFY_GENERAL", { vat_derivation: "derived_by_format" })).toEqual({ vat_derivation: "derived_by_format" });
    expect(sanitizeAnswerClass("VENDOR_VERIFY_GENERAL", { vat_derivation: "PRIVATE_LABEL" })).toBeUndefined();
    expect(sanitizeAnswerClass("VENDOR_VERIFY_GENERAL", { verdict: "not_an_eu_registered_form" })).toEqual({ verdict: "not_an_eu_registered_form" });
    expect(sanitizeAnswerClass("VENDOR_VERIFY_GENERAL", { verdict: "not_an_eu_vat_number" })).toBeUndefined();
  });
});
