// FINANCIAL_DATA's BTC leg needs exactly two quantities: the Coinbase spot and the chain tip height, which the emission
// schedule turns into issued supply. The tip height is one number two independent sources publish - not a series and not
// an estimate - so when the first cannot be read the second answers the same question, and the answer says which one
// answered. The supply arithmetic is unchanged either way.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/financial-data-tip-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
beforeAll(() => { process.env.SEC_USER_AGENT = "VeriReceipt tests contact@example.com"; });
afterAll(() => { delete process.env.SEC_USER_AGENT; rmSync(scratch, { recursive: true, force: true }); });
afterEach(() => { vi.unstubAllGlobals(); });
import { handleFinancialData, btcSupplyAtHeight } from "../src/handlers/financialData";
import { getReceiptEvidence } from "../src/core/storage";
const btcSpot = readFileSync(join(__dirname, "fixtures/financial-data/coinbase-btc-usd.json"), "utf8");
const tip = readFileSync(join(__dirname, "fixtures/financial-data/mempool-tip.txt"), "utf8");
const SPOT = 60970.905;
const FALLBACK_HEIGHT = 979117; // blockchain.info /q/getblockcount, read live 2026-12-07T05:22:56Z
function stub(opts: { tipDown: boolean; spotDown?: "always" | "first" }): string[] {
  const calls: string[] = [];
  let spotCalls = 0;
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    calls.push(u);
    if (u.includes("coinbase")) {
      spotCalls += 1;
      if (opts.spotDown === "always" || (opts.spotDown === "first" && spotCalls === 1)) throw new TypeError("fetch failed");
      return new Response(btcSpot, { status: 200 });
    }
    if (u.includes("mempool.space")) {
      if (opts.tipDown) throw new TypeError("fetch failed"); // transport failure: no status, no body
      return new Response(tip, { status: 200 });
    }
    if (u.includes("blockchain.info/q/getblockcount")) return new Response(String(FALLBACK_HEIGHT), { status: 200 });
    throw new Error(`unexpected ${u}`);
  });
  return calls;
}
describe("the BTC tip height when the first source cannot be read", () => {
  it("answers from the second source, with the same supply arithmetic and the source named", async () => {
    const calls = stub({ tipDown: true });
    const out: any = await handleFinancialData({ asset: "BTC" });
    const supply = btcSupplyAtHeight(FALLBACK_HEIGHT);
    expect(out.market_cap_usd).toBe(Math.round(SPOT * supply));
    expect(out.volume_24h_usd).toBeNull();
    expect(String(out.metrics)).toContain(`at tip ${FALLBACK_HEIGHT}`);
    const a = String(out.answer);
    expect(a).toContain(`read from blockchain.info because the first tip source could not be reached`);
    expect(a).toContain(String(FALLBACK_HEIGHT));
    expect(String(out.source)).toContain("blockchain.info tip height");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.tip_source).toBe("blockchain.info");
    expect(ev.tip_height).toBe(FALLBACK_HEIGHT);
    expect(ev.derivation).toContain("blockchain.info tip height");
    expect(calls.some((c) => c.includes("blockchain.info"))).toBe(true);
    // The audit artifact names what answered: the fallback host, never the one that did not.
    expect(String(out.receipt.upstream_url)).toContain("blockchain.info");
    expect(String(out.receipt.upstream_url)).not.toContain("mempool.space");
  });
  it("a spot failure is the unchanged 502 and never re-reads the tip: the fallback is not a second chance for the spot", async () => {
    const calls = stub({ tipDown: false, spotDown: "first" }); // Coinbase fails once, then would answer
    let caught: any;
    try { await handleFinancialData({ asset: "BTC" }); } catch (e) { caught = e; }
    expect(caught).toBeDefined();
    expect(caught.status).toBe(502);
    expect(caught.code).toBe("SOURCE_UNREACHABLE");
    expect(String(caught.message)).toContain("a BTC source could not be reached");
    expect(calls.filter((c) => c.includes("coinbase"))).toHaveLength(1); // one attempt, not a retry
    expect(calls.some((c) => c.includes("blockchain.info"))).toBe(false); // the tip was never re-read
    expect(calls.some((c) => c.includes("mempool.space"))).toBe(true); // the tip source answered; it is not the failure
  });
  it("NEGATIVE: when the first source answers, nothing about a fallback appears and the source is unchanged", async () => {
    const calls = stub({ tipDown: false });
    const out: any = await handleFinancialData({ asset: "BTC" });
    const supply = btcSupplyAtHeight(Number(tip.trim()));
    expect(out.market_cap_usd).toBe(Math.round(SPOT * supply));
    const a = String(out.answer);
    expect(a).not.toContain("read from blockchain.info");
    expect(String(out.source)).toContain("mempool.space tip height");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.tip_source).toBe("mempool.space");
    expect(calls.some((c) => c.includes("blockchain.info"))).toBe(false);
    expect(String(out.receipt.upstream_url)).toContain("mempool.space");
  });
});
