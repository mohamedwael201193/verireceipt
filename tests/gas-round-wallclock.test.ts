// The round's budget: one hanging host must not push a round past the time it took before the height read existed.
// The env var is set before the module graph loads, so the RPC budget read at import time is the short one.
process.env.RPC_TIMEOUT_MS = "400";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const dir = mkdtempSync("/tmp/gas-wallclock-");
process.env.SQLITE_PATH = join(dir, "receipts.sqlite");

afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

/** A host that never answers, and honours the abort signal the way a real socket does. */
function hang(init?: { signal?: AbortSignal }): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

describe("a round's wall clock", () => {
  it("polls legs together, so a hanging host and a hanging height read cost one budget, not two", async () => {
    // Imported here so RPC_TIMEOUT_MS is the 400ms set above, not the 12s default.
    const { handleGasPrice } = await import("../src/handlers/gasPrice");
    const { CHAIN_RPCS } = await import("../src/config/chains");
    const { RPC_TIMEOUT_MS } = await import("../src/core/evmRpc");
    expect(RPC_TIMEOUT_MS).toBe(400);
    const ETH: string[] = CHAIN_RPCS.ethereum; // 3 legs
    const firstSeen = new Map<string, number>();
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string; signal?: AbortSignal }) => {
      const u = String(url);
      if (u.includes("api.coinbase.com")) {
        return new Response(JSON.stringify({ data: { base: "ETH", currency: "USD", amount: "3000" } }));
      }
      const method = String((JSON.parse(init?.body ?? "{}") as { method?: string }).method);
      if (!firstSeen.has(u)) firstSeen.set(u, Date.now());
      // leg 1 hangs on everything; leg 2 answers the price and hangs on the height.
      if (u === ETH[1]) return hang(init);
      if (method === "eth_blockNumber" && u === ETH[2]) return hang(init);
      const result = method === "eth_blockNumber" ? "0x2000" : "0x77359400";
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    });
    const started = Date.now();
    const out = await handleGasPrice({ chain: "ethereum" });
    const elapsed = Date.now() - started;
    // Legs 0 and 2 agree on 2 gwei, so the answer is served even though one host never spoke.
    expect(out.gas_price_gwei).toBe(2);
    // The legs were asked together: every host's first call went out inside a few milliseconds of the others.
    const starts = [...firstSeen.values()];
    expect(starts.length).toBe(ETH.length);
    expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(50);
    // And the whole request, fee-context reads included, stays inside a few budgets rather than one per host in turn.
    expect(elapsed).toBeLessThan(RPC_TIMEOUT_MS * 5);
  }, 20000);
});
