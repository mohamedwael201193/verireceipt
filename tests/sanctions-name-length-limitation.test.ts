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
// The limit is the intent's own request cap: `name` is a string slot of max_bytes
// 256 in the published contract, and max_bytes is UTF-8 bytes.
const atLimit = "Q".repeat(256);
const over = "Q".repeat(257);
// Two UTF-8 bytes per character and every one of them survives normalization
// (NFD drops the accent), so 130 characters is 260 bytes: over the cap while well
// under 200 characters. A character-count limit would have screened it.
const wideOver = "é".repeat(130);
const wideUnder = "é".repeat(120);

describe("SANCTIONS_SCREENING_MATCH_GENERAL name length", () => {
  it("screens a name between 201 and 256 bytes instead of limiting it, and returns a boolean and a score", async () => {
    stub();
    const r: any = await handleSanctionsScreen({ name: "Q".repeat(210) });
    expect(r.reason_code).toBeUndefined();
    expect(r.matched).toBe(false);
    expect(typeof r.match_score).toBe("number");
    expect(r.measured).toBeUndefined();
    expect(r.name_length_bytes).toBeUndefined();
    expect(r.name_limit_bytes).toBeUndefined();
  });
  it("screens exactly 256 bytes and answers 257 bytes as unscreened: the boundary has both sides", async () => {
    stub();
    const near: any = await handleSanctionsScreen({ name: atLimit });
    expect(near.reason_code).toBeUndefined();
    expect(near.matched).toBe(false);
    expect(typeof near.match_score).toBe("number");
    const far: any = await handleSanctionsScreen({ name: over });
    expect(far.reason_code).toBe("NAME_TOO_LONG");
    expect(far.matched).toBeNull();
    expect(far.name_length_bytes).toBe(257);
    expect(far.name_limit_bytes).toBe(256);
  });
  it("measures the limit in UTF-8 bytes: a 130-character name over 256 bytes is unscreened", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    expect(Buffer.byteLength(wideOver, "utf8")).toBe(260);
    expect(wideOver.length).toBe(130);
    const r: any = await handleSanctionsScreen({ name: wideOver });
    expect(r.reason_code).toBe("NAME_TOO_LONG");
    expect(r.name_length).toBe(130);
    expect(r.name_length_bytes).toBe(260);
    expect(r.matched).toBeNull();
    expect(r.match_score).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });
  it("screens a multibyte name under 256 bytes, so the byte limit is not a blanket refusal", async () => {
    stub();
    expect(Buffer.byteLength(wideUnder, "utf8")).toBe(240);
    const r: any = await handleSanctionsScreen({ name: wideUnder });
    expect(r.reason_code).toBeUndefined();
    expect(r.matched).toBe(false);
    expect(typeof r.match_score).toBe("number");
  });
  it("states the measured length in bytes and the limit in the answer, and never repeats the name", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleSanctionsScreen({ name: over });
    expect(String(r.answer)).toContain("the name is 257 UTF-8 bytes (257 characters)");
    expect(String(r.answer)).toContain("at most 256 UTF-8 bytes");
    expect(String(r.answer)).toContain("matched is null (not false)");
    expect(String(r.answer)).toContain("was not shortened to fit");
    // The reason we do not truncate, held as a served sentence: a future reader must
    // not be able to drop it without this going red.
    expect(String(r.answer)).toContain("a name cut at 256 bytes would be a different person");
    expect(String(r.answer)).not.toContain("QQQQ");
    expect(JSON.stringify(r)).not.toContain("QQQQ");
  });
  it("answers an over-cap name as unscreened rather than refusing the request", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const r: any = await handleSanctionsScreen({ name: over });
    expect(r.reason_code).toBe("NAME_TOO_LONG");
    expect(r.name).toBeNull();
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
  it("is not a clearance: a long name carries no no-match claim about the person", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleSanctionsScreen({ name: over });
    expect(r.matched).not.toBe(false);
    expect(String(r.answer)).toContain("not a clearance");
    expect(String(r.answer)).not.toContain("no match above threshold");
  });
});
