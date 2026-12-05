// GAS_PRICE_GENERAL: a chain we do not serve is answered as a disclosed limitation, not refused with 422
// CHAIN_NOT_SERVED. No quote is made and no other chain's value is substituted.
import { afterEach, it, expect, vi } from "vitest";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => { }) }));
import { saveReceipt } from "../src/core/storage";
import { handleGasPrice } from "../src/handlers/gasPrice";
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); vi.restoreAllMocks(); });
it("a chain we do not serve is answered with the limitation, the chain read, and no number", async () => {
  const f = vi.fn(async () => { throw new Error("no quorum may be contacted"); });
  vi.stubGlobal("fetch", f);
  const r: any = await handleGasPrice({ chain: "solana" });
  expect(r).toMatchObject({ chain: "solana", gas_price_gwei: null, measured: false, reason_code: "CHAIN_NOT_SERVED", receipt_stored: false, verdict: "unverified", confidence: 0 });
  expect(r.served_chains).toEqual(expect.arrayContaining(["ethereum", "base"]));
  // Nothing was measured, so the field that means "how many sources agreed" is null, never the reason sentence.
  expect((r.receipt as Record<string, unknown>).quorum_votes).toBeNull();
  expect(r.audit_url).toBeUndefined();
  expect((r.receipt as Record<string, unknown>).audit_url).toBeUndefined();
  expect(String(r.answer)).toContain("No gas price was measured: gas price for 'solana' is not served by any reviewed quorum, so no quote was made");
  expect(String(r.answer)).toContain("gas_price_gwei is null (not zero), no other chain's value was substituted, and no receipt was written for this answer");
  expect(String(r.answer)).toContain("Served chains:");
  expect(String(r.source)).toContain("no quorum was contacted");
  // The provenance sentence says the count is not a measurement, so a reader cannot take the null for a zero.
  expect(String(r.source)).toContain("quorum_votes is not a measured count (null, not zero)");
  expect(f).not.toHaveBeenCalled();
  expect(saveReceipt).not.toHaveBeenCalled();
});
it("a chain name that is not even a chain is answered the same way, with a bounded label echoed back", async () => {
  const f = vi.fn(async () => { throw new Error("no quorum may be contacted"); });
  vi.stubGlobal("fetch", f);
  const r: any = await handleGasPrice({ chain: "Narnia" });
  expect(r).toMatchObject({ chain: "Narnia", gas_price_gwei: null, reason_code: "CHAIN_NOT_SERVED", verdict: "unverified" });
  expect(String(r.answer)).toContain("'Narnia'");
  expect(f).not.toHaveBeenCalled();
});
it("the limitation carries no audit link and no stored receipt, like the other limitation answers", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
  const r: any = await handleGasPrice({ chain: "solana" });
  expect(r.receipt).toBeDefined();
  expect((r.receipt as Record<string, unknown>).quorum_votes).toBeNull();
  expect((r.receipt as Record<string, unknown>).audit_url).toBeUndefined();
  expect(r.receipt_stored).toBe(false);
  expect(saveReceipt).not.toHaveBeenCalled();
});
