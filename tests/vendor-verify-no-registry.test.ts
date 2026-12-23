// A COUNTRY THAT WAS NEVER IN VIES IS NOT A SCOPE ERROR (2026-12-23). Norway has never been a VIES member state, so a
// Norwegian VAT number used to leave this intent as a 422 VIES_SCOPE - a certain zero on a field whose registered
// description is "VAT or tax identifier" with no VIES restriction. Norway's Enhetsregisteret is keyless and answers by
// organisasjonsnummer, which is exactly what a Norwegian VAT number carries, so the ask is answerable.
//
// The bodies here are shaped from a live probe of data.brreg.no on 2026-12-23 (974761076 SKATTEETATEN, 923609016
// EQUINOR ASA, both registrertIMvaregisteret true; 999999999 answered 404). They are constructed from that response,
// not byte captures, and no assertion here is about the register's real content - only about our answer.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/vendor-no-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleVendorVerify } from "../src/handlers/vendorVerify";

const entity = (num: string, navn: string, mva: boolean, gate: string, postnummer: string, poststed: string) => JSON.stringify({
  organisasjonsnummer: num, navn, registrertIMvaregisteret: mva,
  forretningsadresse: { adresse: [gate], postnummer, poststed, land: "Norge", landkode: "NO" },
});
const SKATTEETATEN = entity("974761076", "SKATTEETATEN", true, "Fredrik Selmers vei 4", "0663", "OSLO");
const EQUINOR = entity("923609016", "EQUINOR ASA", true, "Forusbeen 50", "4035", "STAVANGER");
const NOT_VAT_REGISTERED = entity("111111111", "ENKELT PERSONFORETAK", false, "Storgata 1", "0155", "OSLO");

const stub = (status: number, body: string) => { const f = vi.fn(async () => new Response(body, { status })); vi.stubGlobal("fetch", f); return f; };

describe("a Norwegian VAT number is answered from Norway's own register", () => {
  it("answers NO974761076 from the Enhetsregisteret, naming the register in the first sentence", async () => {
    const f = stub(200, SKATTEETATEN);
    const out: any = await handleVendorVerify({ vat_number: "NO974761076" });
    expect(out.valid).toBe(true);
    expect(out.registered_name).toBe("SKATTEETATEN");
    expect(String(out.registered_address)).toContain("Fredrik Selmers vei 4");
    expect(out.vat_register).toBe("Brønnøysund Register Centre, Enhetsregisteret");
    // The first sentence has to say what this is, because a national register's verdict is not a VIES verdict.
    const answer = String(out.answer);
    expect(answer.startsWith("Norway is not a VIES member state: this is Norway's national VAT register")).toBe(true);
    expect(answer).toContain("not VIES");
    expect(answer).toContain("does not confirm that");
    expect(String(out.source)).toContain("Brønnøysund");
    // The receipt is over the register's own body, and the URL is the register's.
    expect(out.receipt.raw_response_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(String(out.receipt.upstream_url)).toContain("data.brreg.no/enhetsregisteret/api/enheter/974761076");
    expect(String(f.mock.calls[0][0])).toContain("974761076");
  });

  it("answers NO923609016 as EQUINOR ASA", async () => {
    stub(200, EQUINOR);
    const out: any = await handleVendorVerify({ vat_number: "NO923609016" });
    expect(out.valid).toBe(true);
    expect(out.registered_name).toBe("EQUINOR ASA");
    expect(String(out.registered_address)).toContain("Forusbeen 50");
  });

  it("a well-formed number with no entity is valid false from a register that answered, never a refusal", async () => {
    stub(404, "");
    const out: any = await handleVendorVerify({ vat_number: "NO999999999" });
    expect(out.valid).toBe(false);
    const answer = String(out.answer);
    expect(answer).toContain("No entity with organisasjonsnummer 999999999 is in");
    expect(answer).toContain("real negative from a register that answered");
    // The distinction that matters: a 404 is the register answering, so it is a verdict, not a limitation.
    expect(out.verdict).toBe("verified");
    expect(out.receipt.raw_response_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("an entity that exists but is not in the VAT register is valid false, and says which of the two facts it is", async () => {
    stub(200, NOT_VAT_REGISTERED);
    const out: any = await handleVendorVerify({ vat_number: "NO111111111" });
    expect(out.valid).toBe(false);
    const answer = String(out.answer);
    expect(answer).toContain("ENKELT PERSONFORETAK");
    expect(answer).toContain("not registered in the Norway VAT register");
    // A found-but-unregistered entity must not read as "no such entity": that would be a false statement about the register.
    expect(answer).not.toContain("No entity with organisasjonsnummer");
  });

  it("an eight-digit Norwegian number is a shape refusal, INVALID_VAT, not a VIES scope refusal", async () => {
    const f = stub(200, SKATTEETATEN);
    await expect(handleVendorVerify({ vat_number: "NO12345678" })).rejects.toMatchObject({ code: "INVALID_VAT" });
    await expect(handleVendorVerify({ vat_number: "NO12345678" })).rejects.not.toMatchObject({ code: "VIES_SCOPE" });
    expect(f).not.toHaveBeenCalled();
  });

  it("an unreachable register is a 200 with valid null, never a 5xx and never a scope refusal", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("synthetic registry outage"); }));
    const out: any = await handleVendorVerify({ vat_number: "NO974761076" });
    expect(out.valid).toBeNull();
    const answer = String(out.answer);
    expect(answer.startsWith("Norway is not a VIES member state: this is Norway's national VAT register")).toBe(true);
    expect(answer).toContain("did not answer");
    expect(answer).toContain("neither confirmed nor denied");
    expect(String(out.source)).toContain("nothing inferred");
    expect(out.verdict).toBe("unverified");
  });

  it("the receipt changes when the register's body changes", async () => {
    stub(200, SKATTEETATEN);
    const first: any = await handleVendorVerify({ vat_number: "NO974761076" });
    stub(200, SKATTEETATEN.replace('"SKATTEETATEN"', '"SKATTEETATEN (endret)"'));
    const second: any = await handleVendorVerify({ vat_number: "NO974761076" });
    expect(second.receipt.raw_response_sha256).not.toBe(first.receipt.raw_response_sha256);
  });
});

describe("a non-VIES country we cannot read gets a scope statement, not a 422", () => {
  it("US123456789 answers 200 with valid null, names what would close it, and does not call anything", async () => {
    const f = stub(200, "{}");
    const out: any = await handleVendorVerify({ vat_number: "US123456789" });
    expect(out.valid).toBeNull();
    const answer = String(out.answer);
    expect(answer).toContain("US is not a VIES member state");
    expect(answer).toContain("no national VAT register for US is wired into this service");
    expect(answer).toContain("valid is null, not false");
    expect(answer).toContain("Closing it needs a keyless national VAT register for US");
    expect(out.verdict).toBe("unverified");
    expect(f).not.toHaveBeenCalled();
  });
});

describe("the checked time is the register read, not the sentence build", () => {
  it("the answer's checked time and the receipt's fetched_at are the READ, after a clock that moves during the build", async () => {
    // The reviewer reverted vendorVerify.ts:522 to new Date() and the whole vendor suite stayed green, so this case exists
    // to make that regression impossible to ship. The clock moves seven seconds inside the fetch, which is the shape of
    // the gap: the register answered at T, the sentence is built at T+7.
    vi.useFakeTimers();
    const readAt = new Date("2026-12-23T10:00:00.000Z");
    vi.setSystemTime(readAt);
    vi.stubGlobal("fetch", vi.fn(async () => {
      vi.setSystemTime(new Date("2026-12-23T10:00:07.000Z"));
      return new Response(SKATTEETATEN, { status: 200 });
    }));
    const out: any = await handleVendorVerify({ vat_number: "NO974761076" });
    vi.useRealTimers();
    const answer = String(out.answer);
    const m = /\(checked ([0-9T:.Z-]+)\)/.exec(answer);
    expect(m).not.toBeNull();
    const checked = m![1];
    // The read, not the build.
    expect(checked).toBe(readAt.toISOString());
    expect(checked).not.toBe("2026-12-23T10:00:07.000Z");
    // And the two surfaces cannot drift apart: the answer's claim is the receipt's fetched_at.
    expect(out.receipt.fetched_at).toBe(checked);
  });
});
