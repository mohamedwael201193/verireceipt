import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/gleif-legalform-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
import { handleGleifRegistry, legalFormMatch, resetGleifForTests, splitLegalForm } from "../src/handlers/gleifRegistry";
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => resetGleifForTests());
afterEach(() => { resetGleifForTests(); vi.unstubAllGlobals(); });

// Real registry bodies captured from api.gleif.org on 2026-12-07, trimmed to the rows each
// case needs. Every name, LEI and registered number below is the registry's own.
const search = (key: string) => readFileSync(join(__dirname, "fixtures/corporate-gleif/legalform", key + "-search.json"), "utf8");
const raw = (key: string) => readFileSync(join(__dirname, "fixtures/corporate-gleif", key + ".json"), "utf8");
function only(body: string): void {
  vi.stubGlobal("fetch", async () => new Response(body));
}

describe("legal-form resolution", () => {
  it("treats AG and Aktiengesellschaft as the same form and never AG as GmbH", () => {
    expect(legalFormMatch("SIEMENS AG", "Siemens Aktiengesellschaft")).toBe(true);
    expect(legalFormMatch("SIEMENS AG", "Siemens Gesellschaft mit beschränkter Haftung")).toBe(false);
    expect(legalFormMatch("SIEMENS AG", "Siemens GmbH")).toBe(false);
    expect(splitLegalForm("SAMSUNG ELECTRONICS CO LTD")).toEqual({ core: "SAMSUNG ELECTRONICS", form: "limited" });
    expect(splitLegalForm("NESTLE S A")).toEqual({ core: "NESTLE", form: "societe anonyme" });
    // A trailing word that is not a legal form stays part of the name.
    expect(splitLegalForm("SIEMENS HOLDING")).toEqual({ core: "SIEMENS HOLDING", form: null });
  });

  it("resolves Siemens AG to the registered Siemens Aktiengesellschaft", async () => {
    only(search("siemens"));
    const out: any = await handleGleifRegistry("Siemens AG", "DE");
    expect(out.active).toBe(true);
    expect(out.legal_name).toBe("Siemens Aktiengesellschaft");
    expect(out.registration_id).toBe("HRB 6684");
    expect(out.lookup_status).toBe("found");
    expect(String(out.answer)).toContain('Read "Siemens AG" as "Siemens Aktiengesellschaft"');
  });

  it("resolves an accented registered name from the unaccented query: Nestle SA", async () => {
    only(search("nestle"));
    const out: any = await handleGleifRegistry("Nestle SA", "CH");
    expect(out.active).toBe(true);
    expect(out.legal_name).toBe("NESTLÉ S.A.");
  });

  it("refuses a namesake whose legal address sits outside the requested jurisdiction: Samsung in KR", async () => {
    // The register holds one row filed under KR for this name, LEI 335800A16O7QD1TDQO62,
    // and its legal address is KANDIVALI WEST, MUMBAI, IN-MH 400067, India. Serving it would be
    // a confident wrong answer where 54772e8 answers not_found.
    only(search("samsung"));
    const out: any = await handleGleifRegistry("Samsung Electronics Co., Ltd.", "KR");
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("JURISDICTION_MISMATCH");
    expect(out.active).toBeNull();
    expect(out.legal_name).toBeNull();
    expect(out.lei).toBeNull();
    expect(out.lookup_status).toBeNull();
    expect(out.receipt_stored).toBe(false);
    const answer = String(out.answer);
    expect(answer).toContain("legal address in IN, not KR");
    expect(answer).toContain("jurisdiction mismatch");
    expect(answer).toContain("not a finding that the company is absent from the register");
    expect(answer).not.toMatch(/no such company|does not exist/i);
    expect(answer).not.toContain("SAMSUNG ELECTRONICS COMPANY LIMITED");
  });

  it("answers a row with no registered number instead of a 5xx: Siemens Stiftung in DE", async () => {
    // Live GLEIF on 2026-12-07: four DE rows for this name, exactly one of them named
    // "Siemens Stiftung", LEI 391200HRVVXK0TAQJU80, registeredAs null, address München, DE.
    only(search("siemens-stiftung"));
    const out: any = await handleGleifRegistry("Siemens Stiftung", "DE");
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("INCOMPLETE_RECORD");
    expect(out.active).toBeNull();
    expect(out.registration_id).toBeNull();
    expect(out.lookup_status).toBeNull();
    const answer = String(out.answer);
    expect(answer).toContain("entity.registeredAs");
    expect(answer).toContain("no usable registered number");
    expect(answer).not.toMatch(/does not exist|no such company/i);
  });

  it("describes a miss as a search that settled nothing, not as an absence", async () => {
    only(search("siemens"));
    const out: any = await handleGleifRegistry("Siemens Medizintechnik GmbH", "DE");
    expect(out.lookup_status).toBe("not_found");
    expect(out.measured).not.toBe(false);
    const answer = String(out.answer);
    expect(answer).toContain("GLEIF was searched for Siemens Medizintechnik GmbH in DE");
    expect(answer).toContain("no single registry entity could be settled from that name");
    expect(answer).toContain("not a finding that the register holds no such company");
    expect(answer).not.toContain("No exact legal-name match");
  });

  it("leaves every settling case alone: the guard only fires on a contradicting address", async () => {
    only(search("siemens"));
    const siemens: any = await handleGleifRegistry("Siemens AG", "DE");
    expect(siemens.active).toBe(true);
    expect(siemens.legal_name).toBe("Siemens Aktiengesellschaft");
    only(search("bayer"));
    const bayer: any = await handleGleifRegistry("Bayer AG", "DE");
    expect(bayer.active).toBe(true);
    expect(bayer.legal_name).toBe("Bayer Aktiengesellschaft");
    only(search("lufthansa"));
    const lufthansa: any = await handleGleifRegistry("Deutsche Lufthansa AG", "DE");
    expect(lufthansa.active).toBe(true);
    expect(lufthansa.legal_name).toBe("Deutsche Lufthansa Aktiengesellschaft");
    only(search("nestle"));
    const nestle: any = await handleGleifRegistry("Nestle SA", "CH");
    expect(nestle.active).toBe(true);
    expect(nestle.legal_name).toBe("NESTLÉ S.A.");
    only(raw("siemens"));
    const control: any = await handleGleifRegistry("Siemens Aktiengesellschaft", "DE");
    expect(control.registration_id).toBe("HRB 6684");
    expect(control.incorporated).toBe("1996-08-27");
    only(raw("tesco"));
    const tesco: any = await handleGleifRegistry("Tesco PLC", "GB");
    expect(tesco.registration_id).toBe("00445790");
    expect(tesco.incorporated).toBe("1947-11-27");
  }, 30000);

  it("resolves Bayer AG past a same-core GmbH and a same-surname natural person", async () => {
    only(search("bayer"));
    const out: any = await handleGleifRegistry("Bayer AG", "DE");
    expect(out.active).toBe(true);
    expect(out.legal_name).toBe("Bayer Aktiengesellschaft");
    expect(out.registration_id).toBe("HRB 48248");
  });

  it("resolves Deutsche Lufthansa AG past a same-prefix foundation", async () => {
    only(search("lufthansa"));
    const out: any = await handleGleifRegistry("Deutsche Lufthansa AG", "DE");
    expect(out.active).toBe(true);
    expect(out.legal_name).toBe("Deutsche Lufthansa Aktiengesellschaft");
  });

  it("refuses when two registry entities carry the resolved name: Volkswagen AG", async () => {
    only(search("volkswagen"));
    const out: any = await handleGleifRegistry("Volkswagen AG", "DE");
    expect(out.active).toBeNull();
    expect(out.legal_name).toBeNull();
    expect(out.reason_code).toBe("AMBIGUOUS_COMPANY");
    expect(String(out.answer)).not.toContain("VOLKSWAGEN AKTIENGESELLSCHAFT");
  });

  it("does not strip or resolve a trailing word that is not a legal form", async () => {
    only(search("siemens"));
    const out: any = await handleGleifRegistry("Siemens Stiftung", "DE");
    expect(out.active).toBeNull();
    expect(out.lookup_status).toBe("not_found");
    expect(out.legal_name).toBeNull();
  });

  it("leaves the exact-name controls byte-identical: Siemens Aktiengesellschaft", async () => {
    only(raw("siemens"));
    const out: any = await handleGleifRegistry("Siemens Aktiengesellschaft", "DE");
    expect(out.active).toBe(true);
    expect(out.legal_name).toBe("Siemens Aktiengesellschaft");
    expect(out.registration_id).toBe("HRB 6684");
    expect(out.incorporated).toBe("1996-08-27");
    expect(String(out.registered_address)).toContain("München");
    expect(String(out.answer)).not.toContain('Read "');
  });

  it("leaves the exact-name controls byte-identical: Tesco PLC", async () => {
    only(raw("tesco"));
    const out: any = await handleGleifRegistry("Tesco PLC", "GB");
    expect(out.active).toBe(true);
    expect(out.legal_name).toBe("TESCO PLC");
    expect(out.registration_id).toBe("00445790");
    expect(out.incorporated).toBe("1947-11-27");
    expect(String(out.answer)).not.toContain('Read "');
  });
});
