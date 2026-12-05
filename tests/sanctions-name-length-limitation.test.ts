import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/sanctions-len-tests-");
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
const over = "Q".repeat(201);

describe("SANCTIONS_SCREENING_MATCH_GENERAL name length", () => {
  it("answers a 201-character name with the limit disclosed instead of refusing it", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const r: any = await handleSanctionsScreen({ name: over });
    expect(r.reason_code).toBe("NAME_TOO_LONG");
    expect(r.name).toBeNull();
    expect(r.name_length).toBe(201);
    expect(r.name_limit).toBe(200);
    expect(r.matched).toBeNull();
    expect(r.match_score).toBeNull();
    expect(r.matches).toEqual([]);
    expect(r.near_misses).toEqual([]);
    // No lists field at all: an empty list would read as "the lists were checked and
    // none matched", which is the misreading that matters on a sanctions screen.
    expect(r).not.toHaveProperty("lists");
    expect(r.measured).toBe(false);
    expect(r.receipt_stored).toBe(false);
    expect(r.verdict).toBe("unverified");
    expect(r.confidence).toBe(0);
    expect(r.receipt.quorum_votes).toBeNull();
    expect(r.receipt.audit_url).toBeUndefined();
    expect(f).not.toHaveBeenCalled();
  });
  it("states the measured length and the limit in the answer, and never repeats the name", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleSanctionsScreen({ name: over });
    expect(String(r.answer)).toContain("the name is 201 characters");
    expect(String(r.answer)).toContain("at most 200 characters");
    expect(String(r.answer)).toContain("matched is null (not false)");
    expect(String(r.answer)).toContain("was not shortened to fit");
    // The reason we do not truncate, held as a served sentence: a future reader must
    // not be able to drop it without this going red.
    expect(String(r.answer)).toContain("a name cut at 200 characters would be a different person");
    expect(String(r.answer)).not.toContain("QQQQ");
    expect(JSON.stringify(r)).not.toContain("QQQQ");
  });
  it("screens a 200-character name instead of limiting it: the boundary has a near side", async () => {
    stub();
    const r: any = await handleSanctionsScreen({ name: "Q".repeat(200) });
    expect(r.reason_code).toBeUndefined();
    expect(r.matched).toBe(false);
    expect(r.measured).toBeUndefined();
    expect(typeof r.match_score).toBe("number");
  });
  it("is not a clearance: a long name carries no no-match claim about the person", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleSanctionsScreen({ name: over });
    expect(r.matched).not.toBe(false);
    expect(String(r.answer)).toContain("not a clearance");
    expect(String(r.answer)).not.toContain("no match above threshold");
  });
});
