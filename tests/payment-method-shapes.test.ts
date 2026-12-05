import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/payment-shapes-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const mode = vi.hoisted(() => ({ saveFails: false }));
vi.mock("../src/core/storage", async (orig) => {
  const real: any = await orig();
  return { ...real, saveReceipt: async (...a: any[]) => { if (mode.saveFails) throw new Error("disk full"); return real.saveReceipt(...a); } };
});
import { handlePaymentMethod, normalizeBin, resetBinCacheForTests } from "../src/handlers/paymentMethod";
const BIN_424242 = readFileSync(join(__dirname, "fixtures/payment-method/binlist-424242.json"), "utf8");
beforeEach(() => resetBinCacheForTests());
afterEach(() => { mode.saveFails = false; vi.unstubAllGlobals(); });
const S = (r: string) => `No value was measured: ${r}. No result is claimed, and no receipt was written for this answer.`;
const NOTHING = { valid: null, bin: null, network: null, issuing_bank: null, issuing_country: null, card_type: null, measured: false, verdict: "unverified", confidence: 0 };
const live = () => vi.stubGlobal("fetch", async (u: unknown) => String(u).includes("api.dharun.dev") ? new Response("{}", { status: 404 }) : new Response(BIN_424242));
describe("PAYMENT_METHOD_VERIFY answers 200 with nothing measured", () => {
  it("no bin", async () => {
    const out = await handlePaymentMethod({});
    expect(out.answer).toBe(S("no bin was supplied, so no card prefix was looked up; send the leading 6 to 8 digits of the card number"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "MISSING_BIN" });
  });
  it("a bin that is not digits", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const out = await handlePaymentMethod({ bin: "42x242" });
    expect(out.answer).toBe(S("the bin could not be read as digits, so no card prefix was looked up"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "UNREADABLE_BIN" });
    expect(JSON.stringify(out)).not.toContain("42x242");
    expect(f).not.toHaveBeenCalled();
  });
  it("both sources down", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("down"); });
    const out = await handlePaymentMethod({ bin: "424242" });
    expect(out.answer).toBe(S("the BIN reference sources could not both be read, so no issuer, network or country was measured"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "BIN_SOURCES_UNAVAILABLE" });
  });
  it("a receipt that cannot be stored", async () => {
    live(); mode.saveFails = true;
    const out = await handlePaymentMethod({ bin: "424242" });
    expect(out.answer).toBe(S("the lookup could not be evidenced because the receipt could not be stored, so no result is claimed"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "RECEIPT_PERSIST_FAILED" });
  });
});
describe("PAYMENT_METHOD_VERIFY reads the digit spellings callers send", () => {
  it.each(["424242", "4242 42", "4242-42", "424242.0", " 424242 "])("%j is the prefix 424242", async (bin) => {
    live();
    expect(normalizeBin(bin)).toBe("424242");
    const out = await handlePaymentMethod({ bin });
    expect(out).toMatchObject({ bin: "424242", valid: true, network: "visa" });
    expect(out.reason_code).toBeUndefined();
  });
  it("a spaced full number goes to the checksum branch, never upstream", async () => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    expect(await handlePaymentMethod({ bin: "4242 4242 4242 4242" })).toMatchObject({ checksum_assessed: true, luhn_valid: true });
    expect(f).not.toHaveBeenCalled();
  });
  it("only digits are joined: letters, a leading minus and 1.5 stay unreadable", () => {
    for (const t of ["42 x 42", "-424242", "424242.5", "4242 .42"]) expect(normalizeBin(t)).toBe(t);
  });
});
describe("PAYMENT_METHOD_VERIFY logging carries no card digits", () => {
  it("a non-API fault logs a closed label and none of the input", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out: any = await handlePaymentMethod({ bin: { digits: "4242424242424242" } as any });
    expect(out.measured).toBe(false);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.map((l) => JSON.parse(l))).toContainEqual({ event: "payment_method_internal_fault", code: "unexpected" });
    expect(lines.join("")).not.toMatch(/4242/);
    warn.mockRestore();
  });
  it.each(["4242424242424242", "4242 4242 4242 4242", "424242", "42x242"])("every log line of a full request for %j is digit-free", async (bin) => {
    live();
    const sink: string[] = [];
    const spies = (["info", "warn", "log", "error", "debug"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { sink.push(a.map(String).join(" ")); }));
    const { buildServer } = await import("../src/server");
    const app = buildServer();
    try {
      const r = await app.inject({ url: "/v1/payment-method?bin=" + encodeURIComponent(bin) });
      expect(r.statusCode).toBe(200);
    } finally { await app.close(); spies.forEach((s) => s.mockRestore()); }
    const all = sink.join("\n");
    expect(all).not.toMatch(/4242/);
    expect(all).not.toContain("42x242");
    expect(sink.some((l) => l.includes("request_complete"))).toBe(true);
  });
});
