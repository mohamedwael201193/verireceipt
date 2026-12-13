import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const dir = mkdtempSync("/tmp/receipt-not-stored-");
process.env.SQLITE_PATH = join(dir, "receipts.sqlite");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// The SQLite backend refuses every write for this file; the answer must still come back.
vi.mock("../src/core/db", async importOriginal => ({
  ...await importOriginal<typeof import("../src/core/db")>(),
  saveReceipt: vi.fn(async () => { throw new Error("disk full"); }),
}));
import { saveReceipt } from "../src/core/storage";
import { envelope, makeReceipt } from "../src/core/receipt";
import { handleGasPrice } from "../src/handlers/gasPrice";
import { buildServer } from "../src/server";
import { CHAIN_RPCS } from "../src/config/chains";
afterEach(() => vi.unstubAllGlobals());

// A receipt that cannot be stored must not throw away an answer that was already measured: the
// document is marked, the answer returns, and the body says the answer stands without a receipt.
describe("a receipt that cannot be stored does not fail the answer", () => {
  it("saveReceipt swallows the failure and marks the document", async () => {
    const receipt = makeReceipt("TEST_INTENT", "https://example.com/x", "{}", "unit");
    await expect(saveReceipt(receipt, "{}")).resolves.toBeUndefined();
    expect((receipt as { stored?: boolean }).stored).toBe(false);
    expect(typeof (receipt as { store_error?: string }).store_error).toBe("string");
  });

  it("a route answers with the marking in the body instead of a 502", async () => {
    const legs = CHAIN_RPCS.ethereum;
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes("api.coinbase.com")) return new Response(JSON.stringify({ data: { base: "ETH", currency: "USD", amount: "3000" } }));
      const body = JSON.parse(init?.body ?? "{}");
      if (body.method !== "eth_gasPrice") throw new Error("not served in this stub");
      if (!legs.includes(u)) throw new Error("down");
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x3b9aca00" }));
    });
    const out = await handleGasPrice({ chain: "ethereum" });
    expect(out).toMatchObject({ chain: "ethereum", gas_price_gwei: 1, verdict: "verified", receipt_stored: false });
    expect(String(out.receipt_store_error)).toContain("disk full");
    expect(String(out.answer)).toContain("The receipt for this answer could not be stored (the receipt store was unavailable)");
    expect(String(out.answer)).not.toContain("disk full"); // the raw storage message never reaches the answer
    expect((out.receipt as { stored?: boolean }).stored).toBe(false);
  });

  it("the envelope adds nothing when the receipt stored", () => {
    const receipt = makeReceipt("TEST_INTENT", "https://example.com/x", "{}", "unit");
    const out = envelope("TEST_INTENT", { value: 1 }, receipt, { answer: "The value is 1.", verdict: "verified", confidence: 1, source: "unit" });
    expect(out.receipt_stored).toBeUndefined();
    expect(String(out.answer)).toBe("The value is 1.");
    expect(out.value).toBe(1);
  });

  it("the not-measured routes carry the same marking, through the envelope", async () => {
    const app = buildServer();
    try {
      const r = await app.inject({ method: "GET", url: "/v1/api-health" });
      expect(r.statusCode).toBe(200);
      const body = r.json();
      expect(body).toMatchObject({ measured: false, healthy: null, receipt_stored: false });
      expect(String(body.receipt_store_error)).toContain("disk full");
      expect(String(body.answer)).toContain("The receipt for this answer could not be stored (the receipt store was unavailable)");
      expect(String(body.answer)).not.toContain("the receipt records that nothing was measured");
    } finally { await app.close(); }
  });
});
