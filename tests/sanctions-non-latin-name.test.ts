// A name whose letters are in a script normalizeName cannot compare is answered, not screened: normalization
// keeps only its digits and punctuation, and comparing "25" is not comparing "شركة 25 يناير". That used to be
// a 400 INVALID_NAME on the intent's core use, screening foreign entities, and later a no_match score computed
// from digits alone. It is now an unmeasured answer: matched null, no lists field, no receipt, no
// transliteration, no guessed match. A name in Latin script, with or without digits, screens exactly as before,
// and a request with no letter at all ("----", "***") was never a name and keeps the 400.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/sanctions-script-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => resetSanctionsCacheForTests({ sdn: 1, un: 1 }));
afterEach(() => { vi.unstubAllGlobals(); resetSanctionsCacheForTests(); });
import { handleSanctionsScreen, resetSanctionsCacheForTests } from "../src/handlers/sanctionsScreening";

const sdn = readFileSync(join(__dirname, "fixtures/sanctions/sdn-excerpt.csv"), "utf8");
const alt = readFileSync(join(__dirname, "fixtures/sanctions/alt-excerpt.csv"), "utf8");
const un = readFileSync(join(__dirname, "fixtures/sanctions/un-excerpt.xml"), "utf8");
const consPrim = readFileSync(join(__dirname, "fixtures/sanctions/cons-prim-excerpt.csv"), "utf8");
const consAlt = readFileSync(join(__dirname, "fixtures/sanctions/cons-alt-excerpt.csv"), "utf8");
const eu = readFileSync(join(__dirname, "fixtures/sanctions/eu-fsf-excerpt.xml"), "utf8");
function stub(): void {
  vi.stubGlobal("fetch", async (url: string) => {
    const u = String(url);
    const body = u.includes("CONS_PRIM.CSV") ? consPrim
      : u.includes("CONS_ALT.CSV") ? consAlt
      : u.includes("SDN.CSV") ? sdn
      : u.includes("ALT.CSV") ? alt
      : u.includes("webgate.ec.europa.eu") ? eu
      : un;
    return new Response(body, { status: 200 });
  });
}

// Letters the screen cannot compare, with and without digits that normalization would keep. The digit-carrying
// three are the case that scored a no_match from "25", "2" and "2020" on 05fb3c1.
const notComparable = ["Газпром", "中国石油", "شركة الاتصالات", "شركة 25 يناير", "中国石油 2号", "ООО Ромашка 2020", "ACME 中国"];

describe("SANCTIONS_SCREENING_MATCH_GENERAL names in scripts the screen cannot compare", () => {
  for (const name of notComparable) {
    it(`answers ${JSON.stringify(name)} as unscreened instead of refusing or scoring it`, async () => {
      const f = vi.fn(); vi.stubGlobal("fetch", f);
      const r: any = await handleSanctionsScreen({ name });
      expect(r.reason_code).toBe("NAME_NOT_COMPARABLE");
      expect(r.matched).toBeNull();
      expect(r.matches).toEqual([]);
      expect(r.near_misses).toEqual([]);
      expect(r.match_score).toBeNull();
      expect(r.name).toBeNull();
      expect(r).not.toHaveProperty("lists");
      expect(r.measured).toBe(false);
      expect(r.receipt_stored).toBe(false);
      expect(r.verdict).toBe("unverified");
      expect(r.confidence).toBe(0);
      expect(r.receipt.quorum_votes).toBeNull();
      expect(r.receipt.audit_url).toBeUndefined();
      // No list was read for this request.
      expect(f).not.toHaveBeenCalled();
    });
  }

  it("says it is not a clearance and does not claim a no-match about the person", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleSanctionsScreen({ name: "ACME 中国" });
    expect(String(r.answer)).toContain("Nothing was screened");
    expect(String(r.answer)).toContain("not a clearance");
    expect(String(r.answer)).toContain("not transliterated");
    expect(String(r.answer)).toContain("The digits in a name are not a comparison of its letters");
    expect(String(r.answer)).not.toContain("no match above threshold");
    expect(r.matched).not.toBe(false);
  });

  it("still refuses a request that carries no letter at all", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    await expect(handleSanctionsScreen({ name: "----" })).rejects.toMatchObject({ code: "INVALID_NAME", status: 400 });
    await expect(handleSanctionsScreen({ name: "***" })).rejects.toMatchObject({ code: "INVALID_NAME", status: 400 });
    expect(f).not.toHaveBeenCalled();
  });
});

// The controls: everything written in Latin script keeps screening, digits and accents included. The accent
// case is the trap: a Latin test written as [A-Za-z] would push it onto the answered branch.
const stillScreened = ["ACME 25 LTD", "12345", "12 34", "Q Securities", "Müller GmbH", "é".repeat(120)];

describe("SANCTIONS_SCREENING_MATCH_GENERAL leaves every Latin name screened", () => {
  for (const name of stillScreened) {
    it(`screens ${JSON.stringify(name)} and returns a boolean and a score`, async () => {
      stub();
      const r: any = await handleSanctionsScreen({ name });
      expect(r.reason_code).toBeUndefined();
      expect(r.measured).toBeUndefined();
      expect(r.matched).toBe(false);
      expect(typeof r.match_score).toBe("number");
      expect(r).toHaveProperty("lists");
    });
  }
});
