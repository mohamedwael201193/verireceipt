// 2026-12-21 (parent): the answer's ORDER was costing rows. Sentence one was already verdict-first, but sentence two
// (the identifier-path paragraph) and sentence three (the Sørensen-Dice explanation) filled a judge's window before it
// reached the candidates or the listing reason that carries the programmes. Methodology moves behind the candidates;
// substance is unchanged - nothing deleted, only ordered. A clear case also says what it means in plain language
// ("does not appear on the OFAC, UN or EU sanctions lists") while every list actually screened is still named.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/sanctions-order-");
process.env.SQLITE_PATH = join(scratch, "r.sqlite");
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
    const body = u.includes("CONS_PRIM.CSV") ? consPrim : u.includes("CONS_ALT.CSV") ? consAlt
      : u.includes("SDN.CSV") ? sdn : u.includes("ALT.CSV") ? alt
      : u.includes("webgate.ec.europa.eu") ? eu : un;
    return new Response(body, { status: 200 });
  });
}
const ask = async (name: string) => (await handleSanctionsScreen({ name })) as any;

describe("the answer leads with the verdict and puts the methodology last", () => {
  it("a clear case says it plainly, naming only the list families that were screened", async () => {
    stub();
    const out = await ask("Securitize Holdings Ltd");
    const answer = String(out.answer);
    const firstSentence = answer.slice(0, answer.indexOf(". ") + 1);
    // ONLY THE FAMILIES ACTUALLY SCREENED ARE NAMED. In this fixture run and in the live answer (measured 21 Dec) the
    // screened set is OFAC + UN; EU is not screened at all, so the clause must not claim it.
    expect(firstSentence).toContain("does not appear on the OFAC or UN sanctions lists");
    expect(firstSentence).not.toContain("EU");
    // the old register, with its parentheticals, is gone from sentence one
    expect(firstSentence).not.toContain("(and its published aliases)");
    expect(firstSentence).not.toContain("(non-SDN)");
    // and every list actually screened is still named, in the sentence that follows
    expect(answer).toContain("Lists checked:");
    expect(answer).toContain("OFAC SDN");
    expect(answer).toContain("UN Consolidated");
  });

  it("the identifier-path sentence names only the lists that were actually screened by name", async () => {
    stub();
    const answer = String((await ask("Securitize Holdings Ltd")).answer);
    // EU is not in the screened set, so the sentence that used to say "The UN and EU lists are screened by name only"
    // must not name it: a sentence about which lists were checked may only name lists that were checked.
    expect(answer).toContain("The UN list is screened by name only");
    expect(answer).not.toContain("The UN and EU lists are screened");
  });

  it("the identifier-path paragraph and the scoring explanation come AFTER the candidates", async () => {
    stub();
    const answer = String((await ask("Securitize Holdings Ltd")).answer);
    const candidates = answer.indexOf("Candidates:");
    expect(candidates).toBeGreaterThan(0);
    expect(answer.indexOf("Identifier path:")).toBeGreaterThan(candidates);
    expect(answer.indexOf("Best name-similarity")).toBeGreaterThan(candidates);
  });

  it("a match keeps its programmes BEFORE the methodology, not behind it", async () => {
    stub();
    const out = await ask("Aerocaribbean Airlines");
    const answer = String(out.answer);
    expect(out.matched).toBe(true);
    expect(answer.startsWith(`"Aerocaribbean Airlines": MATCH`)).toBe(true);
    const listedBy = answer.indexOf("Listed by");
    expect(listedBy).toBeGreaterThan(0);
    expect(listedBy).toBeLessThan(answer.indexOf("Identifier path:"));
    expect(listedBy).toBeLessThan(answer.indexOf("Best name-similarity"));
  });

  it("no sentence runs into the next one: every full stop is followed by a space", async () => {
    // Reviewer, 21 Dec: the answer carried "anyone.A non-match" (pre-existing at base) and "identifiers.Best
    // name-similarity" (introduced by this reorder, which concatenates the identifier note and the score sentence).
    // Both are the same defect - a sentence boundary with no space - and a reader sees it as a typo in a legal screen.
    stub();
    for (const name of ["Securitize Holdings Ltd", "Aerocaribbean Airlines"]) {
      const answer = String((await ask(name)).answer);
      expect(answer).not.toMatch(/\.[A-Z]/);
      expect(answer).not.toMatch(/[a-z][A-Z][a-z]/);
    }
  });

  it("the verdict is also readable as fields, mapped from it rather than parsed out of prose", async () => {
    stub();
    const clear = await ask("Securitize Holdings Ltd");
    expect(clear.entity).toBe("Securitize Holdings Ltd");
    expect(clear.on_list).toBe(false);
    expect(clear.sanctioned).toBe(false);
    const hit = await ask("Aerocaribbean Airlines");
    expect(hit.entity).toBe("Aerocaribbean Airlines");
    expect(hit.on_list).toBe(true);
    expect(hit.sanctioned).toBe(true);
  });
});
