import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/sanctions-legal-form-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => resetSanctionsCacheForTests({ sdn: 1, un: 1 })); // fixtures are real-format excerpts
afterEach(() => { vi.unstubAllGlobals(); resetSanctionsCacheForTests(); });
import { handleSanctionsScreen, matchScore, resetSanctionsCacheForTests } from "../src/handlers/sanctionsScreening";
import { getReceiptEvidence } from "../src/core/storage";
// Real rows from the OFAC SDN list and its alias file, retrieved
// 2026-11-27 (SHA-256 89b2a6d6d825d3a0a5033c9d523ef8a5e05a0b766ccff1ad934aea7436da49b9
// for SDN.CSV and 2e342dc26cd1df3e11efba14d54d61d9290e255b502667b5eb2244e203b3ff5a
// for ALT.CSV) — the exact list bytes recorded in graded receipt
// rcpt_2ZJWV2G5XZDSTWD2YZK98VEJIF, where the query "MTS BANK" answered
// matched=false with best score 0.8 against the SDN alias "PJSC MTS BANK":
// the Dice score on {mts, bank} vs {pjsc, mts, bank} is 0.8, under the
// 0.85 threshold, on the legal-form token alone.
//
// The rule is deliberately narrow (reviewer measurement on the real SDN+ALT
// lists, 39,528 names): scoring any stripped PAIR would have put 1,908
// different-core pairs newly at or above 0.85 (e.g. "AL RAWDA EXCHANGE AND
// MONEY TRANSFERS" vs "AL-FADEL EXCHANGE AND MONEY TRANSFER COMPANY",
// 0.727 -> 0.865). Only an exactly equal stripped core scores 1; every
// other pair keeps its raw score. Measured on the same lists under this
// rule: 1,195 same-core pairs newly score 1 (the intended true matches,
// e.g. "TAJCO" vs "TAJCO COMPANY LLC") and zero different-core pairs
// move to or above 0.85.
const sdnMts = readFileSync(join(__dirname, "fixtures/sanctions/sdn-mts-excerpt.csv"), "utf8");
const altMts = readFileSync(join(__dirname, "fixtures/sanctions/alt-mts-excerpt.csv"), "utf8");
const un = readFileSync(join(__dirname, "fixtures/sanctions/un-excerpt.xml"), "utf8");
const eu = readFileSync(join(__dirname, "fixtures/sanctions/eu-fsf-excerpt.xml"), "utf8");
const consPrim = readFileSync(join(__dirname, "fixtures/sanctions/cons-prim-excerpt.csv"), "utf8");
const consAlt = readFileSync(join(__dirname, "fixtures/sanctions/cons-alt-excerpt.csv"), "utf8");
function stubMts(): void {
  vi.stubGlobal("fetch", async (url: string) => {
    const u = String(url);
    // CONS_ALT.CSV contains the substring "ALT.CSV", so the consolidated
    // URLs must be routed first.
    const body = u.includes("CONS_PRIM.CSV") ? consPrim
      : u.includes("CONS_ALT.CSV") ? consAlt
      : u.includes("SDN.CSV") ? sdnMts
      : u.includes("ALT.CSV") ? altMts
      : u.includes("webgate.ec.europa.eu") ? eu
      : un;
    return new Response(body, { status: 200 });
  });
}
describe("sanctions legal-form token stripping", () => {
  it("the graded receipt pair: MTS BANK scores 1.0 against the PJSC alias and the primary", () => {
    expect(matchScore("MTS BANK", "PJSC MTS BANK")).toBe(1);
    expect(matchScore("MTS BANK", "PUBLIC JOINT STOCK COMPANY MTS BANK")).toBe(1);
    // Other legal forms from the token list fold the same way (real SDN alias spellings).
    expect(matchScore("VTB BANK", "VTB BANK PAO")).toBe(1);
    expect(matchScore("MUSTERMANN GMBH", "MUSTERMANN")).toBe(1);
    // The same fold through LTD: dropping "ltd" from the token list must
    // turn this RED (raw Dice on {mts, bank} vs {mts, bank, ltd} is 0.8).
    expect(matchScore("MTS BANK", "MTS BANK LTD")).toBe(1);
    // The core comparison is a token SET: word order inside the core does not matter.
    expect(matchScore("BANK MTS", "MTS BANK PJSC")).toBe(1);
  });
  it("a stripped core that is not exactly equal scores the raw comparison, never more", () => {
    // Raw Levenshtein 6/7 = 0.857143; the stripped cores ("cobank" vs
    // "bank") differ, so the raw score stands and is not lifted to 1.
    expect(matchScore("CoBank", "CO BANK")).toBe(0.857143);
    // "open" is not a legal form: the cores {open, mts, bank} and
    // {mts, bank} differ, so the fka alias stays a raw-scored near match.
    expect(matchScore("MTS BANK", "OPEN JOINT STOCK COMPANY MTS BANK")).toBe(0.5);
    // The reviewer's two measured false positives keep their raw scores.
    expect(matchScore("AL RAWDA EXCHANGE AND MONEY TRANSFERS", "AL-FADEL EXCHANGE AND MONEY TRANSFER COMPANY")).toBe(0.727273);
    // The query repeats the token "a": it now counts once, so raw Dice on
    // {a, trading, fzco} vs {a, wee, trading, co, ltd} is 0.5 and the
    // Levenshtein 0.55 is the raw score. It was 0.666667 while the repeated
    // token was counted twice; still a near match either way, never a match.
    expect(matchScore("A A TRADING FZCO", "A WEE TRADING CO LTD")).toBe(0.55);
  });
  it("guard: 'bank of x' vs 'bank of y' does not newly match, with or without legal forms", () => {
    expect(matchScore("BANK OF AMERICA", "BANK OF CHINA")).toBe(0.666667);
    expect(matchScore("BANK OF AMERICA CORP", "BANK OF CHINA LTD")).toBe(0.55);
  });
  it("guard: a legal-form-only query stays unmatched and never collapses to an empty name", () => {
    expect(matchScore("llc", "PJSC MTS BANK")).toBeLessThan(0.5);
    expect(matchScore("LLC", "LTD")).toBe(0.333333);
    // Both sides are legal-form-only: stripping must not make them identical.
    expect(matchScore("LLC LTD", "LLC")).toBe(0.666667);
  });
  it("look-alike real SDN banks keep their raw scores and stay under the threshold", () => {
    // The look-alike candidates of the graded receipt have different
    // cores, so their scores are the raw ones and no new false match
    // appears.
    expect(matchScore("MTS BANK", "MB BANK")).toBe(0.75);
    expect(matchScore("MTS BANK", "T-BANK")).toBe(0.75);
    expect(matchScore("MTS BANK", "MRB BANK")).toBe(0.75);
    expect(matchScore("MTS BANK", "VTB BANK")).toBe(0.75);
    expect(matchScore("MTS BANK", "VTB BANK PUBLIC JOINT STOCK COMPANY")).toBe(0.25);
  });
  it("the graded query MTS BANK now matches against the real list bytes", async () => {
    stubMts();
    const result = await handleSanctionsScreen({ name: "MTS BANK" });
    expect(result.matched).toBe(true);
    expect(result.match_score).toBe(1);
    const matches = result.matches as { name: string; kind: string; score: number; above_threshold: boolean }[];
    const pjsc = matches.find((m) => m.name === "PJSC MTS BANK");
    expect(pjsc).toMatchObject({ kind: "alias", score: 1, above_threshold: true });
    const primary = matches.find((m) => m.name === "PUBLIC JOINT STOCK COMPANY MTS BANK");
    expect(primary).toMatchObject({ kind: "primary", score: 1, above_threshold: true });
    // Every non-MTS look-alike in the report stays under the threshold.
    for (const m of matches.filter((x) => !x.name.includes("MTS"))) {
      expect(m.above_threshold).toBe(false);
      expect(m.score).toBeLessThan(0.85);
    }
    // The evidence keeps the exact raw list lines of the candidates.
    const receipt = result.receipt as { receipt_id: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    const body = JSON.parse(stored.evidence.toString("utf8"));
    expect(body.candidate_raw_lines.some((l: string) => l.includes('"PJSC MTS BANK"') && l.includes("alias of SDN #40718"))).toBe(true);
    expect(body.scoring).toContain("legal-form");
  });
  it("two empty names score 0", () => {
    expect(matchScore("", "")).toBe(0);
  });
  it("a national legal suffix does not turn a listed entity into a clear", () => {
    // 2026-12-18: the feed asks both "Garantex Europe" and "Garantex Europe OU" for an OFAC SDN entity. Without
    // "ou" in the strip set the shortened form scored 0.8333 against the 0.85 threshold and answered no match.
    expect(matchScore("Garantex Europe", "GARANTEX EUROPE OU")).toBe(1);
    expect(matchScore("Baltic Port Services", "BALTIC PORT SERVICES OY")).toBe(1);
    // The equal-core rule still requires the stripped cores to be identical: a different core keeps its raw score.
    expect(matchScore("AB InBev", "INBEV")).toBeLessThan(0.85);
  });

  it('"spa" is NOT a legal form: it is an ordinary word, and stripping it invented matches', () => {
    // Measured against base before the token was removed: these three went from below threshold to a perfect 1.
    expect(matchScore("Canyon Ranch Spa", "CANYON RANCH")).toBeLessThan(0.85);
    expect(matchScore("Bali Spa", "BALI")).toBeLessThan(0.85);
    expect(matchScore("Wellness Spa Resort", "WELLNESS RESORT")).toBeLessThan(0.85);
  });

  it("a DOTTED legal form is the same form: punctuation inside the abbreviation is not identity", () => {
    // The generic non-alphanumeric collapse split "S.A." into "s a", so the suffix was never stripped and the pair
    // never reached the equal-core rule. Both sides are normalised the same way.
    expect(matchScore("Nestle S.A.", "NESTLE")).toBe(1);
    expect(matchScore("Nestle SA", "NESTLE")).toBe(1);
    expect(matchScore("Nestle S.p.A.", "NESTLE")).toBeLessThan(1); // "spa" is not a legal form, so the core differs
  });
  it("a legal-form-only query against the real list bytes stays unmatched", async () => {
    stubMts();
    const result = await handleSanctionsScreen({ name: "llc" });
    expect(result.matched).toBe(false);
    expect(result.match_score).toBeLessThan(0.85);
    expect(String(result.answer)).toContain("NOT a legal clearance");
  });
});
