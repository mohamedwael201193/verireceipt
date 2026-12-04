import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/vendor-vat-probe-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
vi.mock("../src/handlers/sanctionsScreening", () => ({
  handleSanctionsScreen: vi.fn(async () => ({ matched: false, matches: [], lists: ["OFAC SDN", "UN Consolidated"], match_score: 0, receipt: { receipt_id: "fixture-subreceipt" } })),
}));
import { handleVendorVerify, deriveVatCandidatesByFormat, probeVatCandidates, resetVatProbeForTests } from "../src/handlers/vendorVerify";
import { answerDiagnostics } from "../src/core/answerClass";
import { getReceiptEvidence } from "../src/core/storage";
import { resetGleifForTests } from "../src/handlers/gleifRegistry";

const FX = join(__dirname, "fixtures/vendor-verify");
// Real VIES capture from 2026-11-28: the LU registration is genuine and is the
// only real registration any of these tests asserts.
const LU_VALID = readFileSync(join(FX, "vies-lu-valid.json"), "utf8");
const GLEIF = readFileSync(join(__dirname, "fixtures/vendor-name/apple.json"), "utf8");

// Synthetic test double of the VIES REST reply shape, NOT a capture: it exists
// so the probe branches can be exercised without claiming any registration.
function syntheticVies(num: string, valid: boolean): string {
  return JSON.stringify({
    isValid: valid, requestDate: "2026-12-04T00:00:00.000Z", userError: valid ? "VALID" : "INVALID",
    name: "---", address: "---", requestIdentifier: "", originalVatNumber: num, vatNumber: num,
  });
}

/** VIES stub keyed by member-state code; `down` answers HTTP 500 (retryable). */
function stub(opts: { valid?: string[]; down?: string[] } = {}): string[] {
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    requested.push(u);
    if (u.includes("ec.europa.eu")) {
      const m = /\/ms\/([A-Z]{2})\/vat\/([^?]+)/.exec(u);
      const cc = m?.[1] ?? "";
      const num = decodeURIComponent(m?.[2] ?? "");
      if ((opts.down ?? []).includes(cc)) return new Response("upstream failure", { status: 500 });
      if (cc === "LU" && (opts.valid ?? []).includes("LU")) return new Response(LU_VALID);
      return new Response(syntheticVies(num, (opts.valid ?? []).includes(cc)));
    }
    if (u.includes("api.gleif.org")) return new Response(GLEIF);
    throw new Error(`unexpected fetch ${u}`);
  });
  return requested;
}

const viesCalls = (requested: string[]) => requested.filter((u) => u.includes("ec.europa.eu"));
const viesStates = (requested: string[]) => viesCalls(requested).map((u) => /\/ms\/([A-Z]{2})\//.exec(u)?.[1] ?? "?");

beforeEach(() => { resetVatProbeForTests(); resetGleifForTests(); });
afterEach(() => { vi.unstubAllGlobals(); });

// 8 digits fits FI, DK, HU, CZ, LU and RO: the case the brief names.
const BARE = "26375245";
const VENDOR = "Gulf Trading FZE";

describe("bare number whose format fits several member states", () => {
  it("names the member state when exactly one registry recognises the number", async () => {
    const plan = deriveVatCandidatesByFormat(BARE);
    expect(plan?.candidates.length).toBe(6);
    const requested = stub({ valid: ["LU"] });
    const result = await handleVendorVerify({ vendor: VENDOR, vat_number: BARE });
    expect(result.valid).toBe(true);
    expect(result.vat_number).toBe(`LU${BARE}`);
    expect(result.vat_country_derived).toBe(true);
    expect(String(result.answer)).toContain("exactly one of them recognises it");
    expect(String(result.answer)).toContain("checked against the 6 states in its format table that fit it");
    expect(String(result.answer)).toContain("VIES does not confirm that \"Gulf Trading FZE\" is that company");
    // Every candidate state was asked once; nothing outside the candidate set.
    expect(viesStates(requested).sort()).toEqual([...(plan?.candidates ?? [])].sort());
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", result).answerClass).toMatchObject({ vat_derivation: "derived_by_vies_probe", vies_outcome: "valid" });
  });

  it("stays name-only with valid null when every state checked answers invalid, because the checked set is not every state", async () => {
    const requested = stub({ valid: [] });
    const result = await handleVendorVerify({ vendor: VENDOR, vat_number: BARE });
    // The format table does not cover every VIES state, so a negative from it is
    // not proof of non-registration anywhere.
    expect(result.valid).toBeNull();
    expect(String(result.answer)).toContain("VIES returned no valid registration among the 6 states checked");
    expect(String(result.answer)).toContain("not proof that it is not registered in any other state");
    expect(String(result.answer)).toContain("Per-state VIES results: FI not valid, DK not valid");
    expect(String(result.answer)).not.toContain("is not registered in any of");
    expect(viesStates(requested).length).toBe(6);
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", result).answerClass).toMatchObject({ vies_outcome: "name_only" });
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", result).answerClass?.vat_derivation).toBeUndefined();
  });

  it("stays name-only with valid null when two member states recognise the number", async () => {
    stub({ valid: ["LU", "CZ"] });
    const result = await handleVendorVerify({ vendor: VENDOR, vat_number: BARE });
    expect(result.valid).toBeNull();
    expect(String(result.answer)).toContain("more than one of the 6 states checked recognises the number");
    const named = String(result.answer).match(/recognises the number \(([^)]*)\)/)?.[1] ?? "";
    expect(named.split(", ").sort()).toEqual(["CZ", "LU"]);
    expect(String(result.answer)).toContain("No validity verdict is given");
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", result).answerClass).toMatchObject({ vies_outcome: "name_only" });
  });

  it("stays name-only with valid null when a registry cannot be reached, naming it", async () => {
    stub({ valid: ["LU"], down: ["CZ"] });
    const result = await handleVendorVerify({ vendor: VENDOR, vat_number: BARE });
    expect(result.valid).toBeNull();
    expect(String(result.answer)).toContain("the VIES lookup did not complete for CZ");
    expect(String(result.answer)).toContain("are not a complete set");
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", result).answerClass).toMatchObject({ vies_outcome: "name_only" });
  });

  it("never asks more than six registries even when handed more candidates", async () => {
    const requested = stub({ valid: [] });
    const replies = await probeVatCandidates("26375245", ["FI", "DK", "HU", "CZ", "LU", "RO", "SE", "DE", "PT"]);
    expect(replies).toHaveLength(6);
    expect(viesStates(requested).length).toBe(6);
  });

  it("answers a repeated identical request from the 24 hour candidate cache", async () => {
    const requested = stub({ valid: ["LU"] });
    await handleVendorVerify({ vendor: VENDOR, vat_number: BARE });
    await handleVendorVerify({ vendor: VENDOR, vat_number: BARE });
    expect(viesStates(requested).length).toBe(6);
  });

  it("probes at most six member states and never invents a seventh", async () => {
    expect(deriveVatCandidatesByFormat(BARE)?.candidates.length).toBe(6);
    // 9 digits fits four published patterns (DE, PT, CZ, RO); ES needs a letter
    // at one end, so a purely numeric nine-digit string is not an ES number.
    expect(deriveVatCandidatesByFormat("123456789")?.candidates.sort()).toEqual(["CZ", "DE", "PT", "RO"]);
    const requested = stub({ valid: [] });
    await handleVendorVerify({ vendor: VENDOR, vat_number: "123456789" });
    expect(viesStates(requested).length).toBe(4);
  });
});

describe("the inconclusive receipt and the cache", () => {
  it("embeds every probe answer in the name-only receipt", async () => {
    stub({ valid: ["LU", "CZ"] });
    const result = await handleVendorVerify({ vendor: VENDOR, vat_number: BARE });
    const receipt = result.receipt as { receipt_id: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    const evidence = JSON.parse(String(stored.evidence)) as { vies_probe: { cc: string; status: string; url: string | null; body: string | null }[] };
    expect(evidence.vies_probe).toHaveLength(6);
    expect(evidence.vies_probe.every((p) => p.url?.includes("ec.europa.eu") && typeof p.body === "string")).toBe(true);
    expect(evidence.vies_probe.find((p) => p.cc === "LU")?.status).toBe("valid");
  });

  it("keeps both the probe reason and the legal-form sentence when a non-EU vendor's probe is inconclusive", async () => {
    stub({ valid: ["LU", "CZ"] });
    const result = await handleVendorVerify({ vendor: VENDOR, vat_number: BARE });
    const answer = String(result.answer);
    expect(answer).toContain("more than one of the 6 states checked recognises the number");
    expect(answer).toContain("The stated legal form (FZE) is not one used by companies registered in an EU member state, so the name does not indicate an EU establishment");
    expect(result.verdict).toBe("not_an_eu_registered_form");
    expect(result.valid).toBeNull();
  });

  it("never caches an outage: an unreachable registry is asked again next time", async () => {
    const requested = stub({ down: ["FI", "DK", "HU", "CZ", "LU", "RO"] });
    await handleVendorVerify({ vendor: VENDOR, vat_number: BARE });
    await handleVendorVerify({ vendor: VENDOR, vat_number: BARE });
    // Every state answered with a failure, so nothing definite was cached and the
    // second request asks all six again (with the lookup's own retries on 5xx).
    // 6 states x 3 bounded attempts x 2 requests, because nothing definite was cached.
    expect(viesStates(requested).length).toBe(36);
  });
});

describe("the candidate bound", () => {
  it("returns null below two matches and never above six", () => {
    expect(deriveVatCandidatesByFormat("123456789012")).toBeNull(); // SE alone: derived by format
    expect(deriveVatCandidatesByFormat("12")).toBeNull(); // below the 8-digit floor
    for (const num of ["26375245", "123456789", "1234567890", "12345678"]) {
      const plan = deriveVatCandidatesByFormat(num);
      expect(plan).not.toBeNull();
      expect(plan!.candidates.length).toBeGreaterThanOrEqual(2);
      expect(plan!.candidates.length).toBeLessThanOrEqual(6);
    }
  });
});

describe("the five second probe budget", () => {
  it("reports every candidate unavailable and returns when a registry never answers", async () => {
    vi.useFakeTimers();
    let aborted = 0;
    vi.stubGlobal("fetch", (_url: unknown, init?: { signal?: AbortSignal }) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => { aborted++; reject(new Error("aborted")); });
      });
    });
    try {
      let settled: unknown = "pending";
      void probeVatCandidates("26375245", ["FI", "DK", "HU", "CZ", "LU", "RO"]).then((value) => { settled = value; });
      await vi.advanceTimersByTimeAsync(5000);
      expect(Array.isArray(settled)).toBe(true);
      const replies = settled as { cc: string; status: string }[];
      expect(replies).toHaveLength(6);
      expect(replies.every((r) => r.status === "unavailable")).toBe(true);
      // The abandoned requests were aborted, not left hitting the registry.
      expect(aborted).toBeGreaterThanOrEqual(6);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe("paths that do not probe", () => {
  it("a prefixed number is still a single lookup", async () => {
    const requested = stub({ valid: ["LU"] });
    const result = await handleVendorVerify({ vendor: VENDOR, vat_number: `LU${BARE}` });
    expect(result.valid).toBe(true);
    expect(viesCalls(requested).length).toBe(1);
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", result).answerClass?.vat_derivation).toBeUndefined();
  });

  it("a format that fits exactly one member state is still derived by format", async () => {
    const requested = stub({ valid: [] });
    const result = await handleVendorVerify({ vendor: VENDOR, vat_number: "123456789012" });
    expect(viesCalls(requested).length).toBe(1);
    expect(answerDiagnostics("VENDOR_VERIFY_GENERAL", result).answerClass).toMatchObject({ vat_derivation: "derived_by_format" });
  });
});
