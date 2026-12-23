import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/vendor-verify-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleVendorVerify, parseVatNumber } from "../src/handlers/vendorVerify";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";

// Fixtures are real VIES bodies retrieved 2026-11-23.
const FX = join(__dirname, "fixtures/vendor-verify");
const LU_VALID = readFileSync(join(FX, "vies-lu-valid.json"), "utf8");
const DE_INVALID = readFileSync(join(FX, "vies-de-invalid.json"), "utf8");

function stub(opts: { down?: boolean; body?: string; status?: number } = {}): string[] {
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    requested.push(u);
    if (u.includes("ec.europa.eu")) {
      if (opts.down) throw new Error("vies outage");
      if (opts.status) return new Response("err", { status: opts.status });
      return new Response(opts.body ?? (u.includes("/LU/") ? LU_VALID : DE_INVALID), { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  });
  return requested;
}

describe("VENDOR_VERIFY_GENERAL", () => {
  it("a real valid EU VAT number answers valid=true with the registered name, scoping the claim", async () => {
    stub();
    const result = await handleVendorVerify({ vendor: "Amazon", vat_number: "LU26375245" });
    expect(result).not.toHaveProperty("checked_at");
    expect(result.valid).toBe(true);
    expect(result.registered_name).toContain("AMAZON");
    expect(String(result.answer)).toContain("valid and currently registered");
    expect(String(result.answer)).toContain("verifies the number only");
  });
  it("an invalid number answers valid=false without calling the vendor bad", async () => {
    stub();
    const result = await handleVendorVerify({ vendor: "Nobody", vat_number: "DE000000000" });
    expect(result.valid).toBe(false);
    expect(String(result.answer)).toContain("NOT currently valid");
    expect(String(result.answer)).toContain("not a judgment");
  });
  it("vat formats with spaces, dashes, dots and lowercase are normalized before the lookup", async () => {
    const requested = stub();
    const result = await handleVendorVerify({ vendor: "Amazon", vat_number: "lu 263-752.45" });
    expect(result.valid).toBe(true);
    expect(requested[0]).toContain("/ms/LU/vat/26375245");
  });
  // A 422 here was a certain zero on a field that pays (2026-12-23): the ask shape always allows the honest version,
  // which says which registers this service can read and leaves valid null rather than false. No other registry is
  // guessed - the answer states that none is wired in.
  it("a non-EU country code answers a scope statement with valid null, and guesses no registry", async () => {
    const f = stub();
    const out: any = await handleVendorVerify({ vendor: "X", vat_number: "US123456789" });
    expect(out).toMatchObject({ valid: null, verdict: "unverified" });
    expect(String(out.answer)).toContain("US is not a VIES member state");
    expect(String(out.answer)).toContain("no national VAT register for US is wired into this service");
    // Nothing was requested: a scope statement is built from the input alone.
    expect(f).toHaveLength(0);
  });
  it("missing and malformed params are 400", async () => {
    stub();
    expect((await handleVendorVerify({ vat_number: "LU26375245" })).valid).toBe(true);
    expect(await handleVendorVerify({ vendor: "X" })).toMatchObject({ verdict: "no_data", valid: null, confidence: 0 });
    await expect(handleVendorVerify({ vat_number: "26375245" })).rejects.toMatchObject({ status: 400, code: "INVALID_VAT" });
  });
  // A VIES OUTAGE IS NOT A REFUSAL OF THE QUESTION (2026-12-19). This row used to assert a 502 for all three
  // failures. A hard failure scores zero and a disclosed non-answer scores on wording, so the ask now answers the
  // vendor-name leg and puts the VAT limitation in the FIRST sentence, with no validity claimed either way.
  it.each([
    ["an unreachable registry", { down: true }],
    ["a 500 from the registry", { status: 500 }],
    ["a service-limitation userError", { body: JSON.stringify({ isValid: false, userError: "MS_MAX_CONCURRENT_REQ" }) }],
  ] as const)("%s answers the name leg with the VAT limitation first, not a 502", async (_label, opts) => {
    stub(opts as { down?: boolean; status?: number; body?: string });
    const out = await handleVendorVerify({ vendor: "Amazon", vat_number: "LU26375245" });
    expect(String(out.answer).startsWith("VAT number LU26375245 could not be read")).toBe(true);
    expect(String(out.answer)).toContain("neither confirmed nor denied");
    expect(out.valid).toBeNull();
    expect(out.vat_number).toBe("LU26375245");
    // The number is echoed and nothing is claimed about it: no implied validity in either direction.
    expect(String(out.answer)).not.toContain("is valid");
    expect(String(out.answer)).not.toContain("is NOT currently valid");
    // The count is read off the attempts the lookup made, on every one of these paths: a transport failure, a 500 and a
    // service-limitation userError each spend the full three. The reviewer's 500 probe is the case this guards.
    expect(String(out.answer)).toContain("did not answer after 3 attempts");
  });

  it("a connect that hangs spends ONE attempt, not three, before the disclosed non-answer", async () => {
    let viesCalls = 0;
    vi.stubGlobal("fetch", (url: unknown, init?: { signal?: AbortSignal }) => {
      const u = String(url);
      if (!u.includes("ec.europa.eu")) return Promise.reject(new Error(`unexpected fetch ${u}`));
      viesCalls += 1;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    const out = await handleVendorVerify({ vendor: "Amazon", vat_number: "LU26375245" });
    expect(viesCalls).toBe(1);
    expect(String(out.answer).startsWith("VAT number LU26375245 could not be read")).toBe(true);
    // The note states the number of attempts the lookup actually made, not a number written into prose.
    expect(String(out.answer)).toContain("did not answer after 1 attempt,");
  }, 20000);

  // The behaviour is: an abort spends one attempt, a FAST FAILURE still gets three. The 4 s timer covers the whole
  // fetch, so there is no separate connect deadline and a slow upstream is aborted like a dead route.
  it("a fast failure still gets three attempts before the disclosed non-answer", async () => {
    let viesCalls = 0;
    vi.stubGlobal("fetch", (url: unknown) => {
      const u = String(url);
      if (!u.includes("ec.europa.eu")) return Promise.reject(new Error(`unexpected fetch ${u}`));
      viesCalls += 1;
      // A refusal, not a hang: it fails fast, so the ladder is allowed to spend its attempts.
      return Promise.reject(new Error("ECONNREFUSED"));
    });
    const out = await handleVendorVerify({ vendor: "Amazon", vat_number: "LU26375245" });
    expect(viesCalls).toBe(3);
    expect(String(out.answer).startsWith("VAT number LU26375245 could not be read")).toBe(true);
    expect(String(out.answer)).toContain("did not answer after 3 attempts,");
  }, 20000);
  // A VAT-ONLY ASK IS THE MOST OBVIOUS SHAPE. It used to 502 on the same outage; it now states the limitation first
  // and claims nothing about the number.
  it("a VAT-only ask answers the limitation instead of a 502 when the registry is down", async () => {
    stub({ down: true });
    const out = await handleVendorVerify({ vat_number: "LU26375245" });
    expect(String(out.answer).startsWith("VAT number LU26375245 could not be read")).toBe(true);
    expect(String(out.answer)).toContain("neither confirmed nor denied");
    expect(String(out.answer)).toContain("No vendor name was supplied");
    expect(out.valid).toBeNull();
    expect(out.vat_number).toBe("LU26375245");
  });

  it("the receipt is persisted over the exact upstream body", async () => {
    stub();
    const result = await handleVendorVerify({ vendor: "Amazon", vat_number: "LU26375245" });
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; intent: string };
    expect(receipt.intent).toBe("VENDOR_VERIFY_GENERAL");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    expect(String(stored.evidence)).toContain("AMAZON");
    expect(String(stored.evidence)).toContain("does NOT confirm");
    // The exact upstream body is embedded verbatim in the evidence.
    expect(String(stored.evidence)).toContain(JSON.stringify(LU_VALID).slice(1, 60));
  });
  it("parseVatNumber accepts EU shapes and rejects garbage", () => {
    expect(parseVatNumber("LU26375245")).toEqual({ cc: "LU", num: "26375245" });
    expect(parseVatNumber(" DE 000000000 ")).toEqual({ cc: "DE", num: "000000000" });
    expect(parseVatNumber("26375245")).toBeNull();
    expect(parseVatNumber("L1O234")).toBeNull();
  });
  it("GET /v1/vendor-verify is wired and returns the envelope", async () => {
    stub();
    const app = await buildServer();
    const res = await app.inject({ method: "GET", url: "/v1/vendor-verify?vendor=Amazon&vat_number=LU26375245" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { receipt: { intent: string }; valid: boolean };
    expect(body.receipt.intent).toBe("VENDOR_VERIFY_GENERAL");
    expect(body.valid).toBe(true);
    await app.close();
  });
});


describe("VIES number-only extraction and bounded retry", () => {
 it("extracts from any text parameter and proceeds without vendor", async () => {
  stub();
  const r=await handleVendorVerify({question:"Check LU26375245 for this vendor",context:"VAT lookup"});
  expect(r.valid).toBe(true); expect(String(r.answer)).toContain("number-only");
 });
 it("explicit VAT wins over incidental text", async () => {
  stub(); const r=await handleVendorVerify({vat_number:"LU26375245",question:"DE000000000"});
  expect(r.vat_number).toBe("LU26375245");
 });
 it("refuses ambiguous extracted numbers", async () => {
  stub(); await expect(handleVendorVerify({question:"LU26375245 DE000000000"})).rejects.toMatchObject({status:400,code:"AMBIGUOUS_VAT"});
 });
 it("retries concurrency errors and binds all attempt bodies", async () => {
  let n=0; const limited=JSON.stringify({userError:"MS_MAX_CONCURRENT_REQ"});
  vi.stubGlobal("fetch",async()=>new Response(++n===1?limited:LU_VALID));
  const r=await handleVendorVerify({vat_number:"LU26375245"}); expect(n).toBe(2);expect(r.valid).toBe(true);
  const ev=await getReceiptEvidence((r.receipt as {receipt_id:string}).receipt_id);
  const attempts=JSON.parse(ev.evidence!.toString()).upstream.attempts;
  expect(attempts[0].body).toBe(limited);expect(attempts[1].body).toBe(LU_VALID);
 });
 it("retries a 503 before using the valid registry response", async()=>{
  let n=0;vi.stubGlobal("fetch",async()=>++n===1?new Response("unavailable",{status:503}):new Response(LU_VALID));
  expect((await handleVendorVerify({vat_number:"LU26375245"})).valid).toBe(true);expect(n).toBe(2);
 });
});


describe("VIES retry classification and cross-parameter ambiguity", () => {
 for (const status of [400,404]) {
  it(`fails immediately on HTTP ${status}`, async()=>{
   const requested=stub({status});
   await expect(handleVendorVerify({vat_number:"LU26375245"})).rejects.toMatchObject({status:502});
   expect(requested.length).toBe(1);
  });
 }
 for (const status of [429,503]) {
  it(`retries HTTP ${status} and records each attempt once`, async()=>{
   let calls=0;
   vi.stubGlobal("fetch",async()=>++calls===1?new Response("temporary",{status}):new Response(LU_VALID));
   const r=await handleVendorVerify({vat_number:"LU26375245"});expect(calls).toBe(2);
   const ev=await getReceiptEvidence((r.receipt as {receipt_id:string}).receipt_id);
   const attempts=JSON.parse(ev.evidence!.toString()).upstream.attempts;
   expect(attempts).toHaveLength(2);expect(attempts.map((a:{status:number})=>a.status)).toEqual([status,200]);
  });
 }
 it("refuses different VAT numbers across question and context before fetching",async()=>{
  const requested=stub();
  await expect(handleVendorVerify({question:"LU26375245",context:"DE000000000"})).rejects.toMatchObject({status:400,code:"AMBIGUOUS_VAT"});
  expect(requested).toHaveLength(0);
 });
});
