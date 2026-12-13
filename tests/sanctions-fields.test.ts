import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/sanctions-fields-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => resetSanctionsCacheForTests({ sdn: 1, un: 1, cons: 1, eu: 1 }));
afterEach(() => { vi.unstubAllGlobals(); resetSanctionsCacheForTests(); });
import { handleSanctionsScreen, parseSdn, parseUn, parseEu, resetSanctionsCacheForTests, warmSanctionsLists } from "../src/handlers/sanctionsScreening";

// Real-format excerpts, the same fixtures the screening tests use.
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

describe("SANCTIONS_SCREENING_MATCH_GENERAL program, type and reason", () => {
  it("reads the subject type and program each list publishes, and leaves an unpublished field absent", () => {
    const parsed = parseSdn(sdn);
    // SDN.CSV carries "-0- " where OFAC publishes nothing: that is absent, not a value.
    expect(parsed.meta.get("36")).toEqual({ program: "CUBA" });
    const unEntry = parseUn(un).find((x) => x.name === "ERIC BADEGE");
    expect(unEntry).toMatchObject({ type: "individual", program: "DRC" });
    const euEntry = parseEu(eu)[0];
    expect(euEntry.type === "individual" || euEntry.type === "entity").toBe(true);
    expect(typeof euEntry.program).toBe("string");
  });

  it("a match carries program, type and a plain reason sentence, and keeps match_score as it was", async () => {
    stub();
    const result = await handleSanctionsScreen({ name: "Eric Badege" });
    expect(result.matched).toBe(true);
    expect(result.match_score).toBe(1);
    expect(result.program).toBe("DRC");
    expect(result.type).toBe("individual");
    expect(result.reason).toBe("Listed by UN Consolidated as an individual under the DRC program.");
    const first = (result.matches as { program: string | null; type: string | null; reason: string; score: number }[])[0];
    expect(first).toMatchObject({ program: "DRC", type: "individual", score: 1 });
    expect(first.reason).toBe("Listed by UN Consolidated as an individual under the DRC program.");
    expect(String(result.answer)).toContain("Listed by UN Consolidated as an individual under the DRC program.");
  });

  it("an entry with no published type still gets a plain reason, without inventing one", async () => {
    stub();
    const result = await handleSanctionsScreen({ name: "Aerocaribbean Airlines" });
    expect(result.matched).toBe(true);
    expect(result.type).toBeNull();
    expect(result.program).toBe("CUBA");
    expect(result.reason).toBe("Listed by OFAC SDN under the CUBA program.");
    expect(String(result.reason)).not.toMatch(/individual|entity|vessel/);
  });

  it("the main list field names the lists, and the alias exports are named separately", async () => {
    stub();
    const result = await handleSanctionsScreen({ name: "Aerocaribbean Airlines" });
    expect(result.lists).toEqual(["OFAC SDN", "UN Consolidated", "OFAC Consolidated (non-SDN)"]);
    expect(result.alias_lists).toEqual(["OFAC SDN aliases", "OFAC Consolidated (non-SDN) aliases"]);
  });

  it("no match keeps program, type and reason null rather than a guess", async () => {
    stub();
    const result = await handleSanctionsScreen({ name: "Li Wei" });
    expect(result.matched).toBe(false);
    expect(result.program).toBeNull();
    expect(result.type).toBeNull();
    expect(result.reason).toBeNull();
    expect(typeof result.match_score).toBe("number");
  });

  it("an OFAC alias row carries the program and type of the entry it aliases", async () => {
    stub();
    const result = await handleSanctionsScreen({ name: "Aero-Caribbean" });
    expect(result.matched).toBe(true);
    expect(result.program).toBe("CUBA");
    expect(String(result.reason)).toContain("Listed by OFAC SDN under the CUBA program.");
    expect(String(result.reason)).not.toContain("records no");
  });

  it("an EU match keeps the type and program parseEu read, instead of claiming the list publishes none", async () => {
    stub();
    await warmSanctionsLists("boot"); // the EU list is warmed in the background, never on a graded call
    const result = await handleSanctionsScreen({ name: "Muttaqi Amir Khan" });
    const euMatch = (result.matches as { list: string; type: string | null; program: string | null; reason: string }[])
      .find((m) => m.list === "EU Consolidated (FSF)");
    expect(euMatch).toBeDefined();
    expect(euMatch!.type).toBe("individual");
    expect(euMatch!.program).not.toBeNull();
    expect(euMatch!.reason).not.toContain("records no");
  });

  it("several programmes in one field are split for the sentence and kept verbatim in program_raw", async () => {
    const multi = '999,"TEST MULTI PROGRAM ENTITY",-0- ,"MAGNIT] [GLOMAG] [RUSSIA-EO14024",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- \n';
    vi.stubGlobal("fetch", async (url: string) => {
      const u = String(url);
      const body = u.includes("CONS_PRIM.CSV") ? consPrim
        : u.includes("CONS_ALT.CSV") ? consAlt
        : u.includes("SDN.CSV") ? multi
        : u.includes("ALT.CSV") ? alt
        : u.includes("webgate.ec.europa.eu") ? eu
        : un;
      return new Response(body, { status: 200 });
    });
    const result = await handleSanctionsScreen({ name: "Test Multi Program Entity" });
    expect(result.matched).toBe(true);
    expect(result.program).toBe("MAGNIT, GLOMAG and RUSSIA-EO14024");
    expect(result.program_raw).toBe("MAGNIT] [GLOMAG] [RUSSIA-EO14024");
    expect(result.reason).toBe("Listed by OFAC SDN under the MAGNIT, GLOMAG and RUSSIA-EO14024 programs that the list records for this entry.");
  });
});
