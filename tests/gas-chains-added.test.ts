import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const dir = mkdtempSync("/tmp/gas-chains-added-");
process.env.SQLITE_PATH = join(dir, "receipts.sqlite");
import { handleGasPrice } from "../src/handlers/gasPrice";
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

const RPCS: Record<string, string[]> = {
  linea: ["https://rpc.linea.build", "https://1rpc.io/linea", "https://linea-rpc.publicnode.com"],
  scroll: ["https://rpc.scroll.io", "https://scroll.drpc.org", "https://1rpc.io/scroll"],
  "zksync-era": ["https://mainnet.era.zksync.io", "https://zksync.drpc.org", "https://1rpc.io/zksync2-era"],
  mantle: ["https://rpc.mantle.xyz", "https://mantle.drpc.org", "https://mantle-rpc.publicnode.com"],
};
/** Serves eth_gasPrice per URL (value hex), a Coinbase spot, and fails every other RPC method. */
function stub(values: Record<string, string>, requested: string[] = []) {
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url); requested.push(u);
    if (u.includes("api.coinbase.com")) return new Response(JSON.stringify({ data: { base: "ETH", currency: "USD", amount: "3000" } }));
    const body = JSON.parse(init?.body ?? "{}");
    if (body.method !== "eth_gasPrice") throw new Error("not served in this stub");
    const v = values[u]; if (!v) throw new Error("down");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: v }));
  });
}
const same = (chain: string, v: string) => Object.fromEntries(RPCS[chain].map(u => [u, v]));

describe("added gas chains", () => {
  it.each(Object.keys(RPCS).filter(c => c !== "mantle"))("%s serves its own 3-source quorum with a USD fee", async chain => {
    const req: string[] = []; stub(same(chain, "0x3b9aca00"), req);
    const r = await handleGasPrice({ chain });
    expect(r).toMatchObject({ chain, gas_price_gwei: 1, transfer_fee_usd: 0.063 });
    expect(String(r.answer)).toContain(`on ${chain}`); expect(String((r.limitations as string[]).join(" "))).toContain("Gas price: 3 of 3 sources agreed");
    expect(req.filter(u => !u.includes("coinbase")).every(u => RPCS[chain].includes(u))).toBe(true);
    expect(req.some(u => RPCS[chain].includes(u))).toBe(true);
  });
  it.each(["linea", "scroll", "zksync-era"])("%s prices the fee in ETH: the receipt names the Coinbase ETH-USD spot and only that spot is fetched", async chain => {
    const req: string[] = []; stub(same(chain, "0x3b9aca00"), req);
    const r = await handleGasPrice({ chain });
    const spot = (r.receipt as any).gas_token_spot;
    expect(spot.source).toBe("Coinbase ETH-USD spot"); expect(spot.token_usd).toBe(3000);
    expect(String(spot.formula)).toContain("ETH $3000");
    expect(req.filter(u => u.includes("api.coinbase.com"))).toEqual(["https://api.coinbase.com/v2/prices/ETH-USD/spot"]);
    expect(String((r.limitations as string[]).join(" "))).toContain("ETH $3000");
  });
  it("mantle fetches no spot at all and its receipt carries no gas_token_spot", async () => {
    const req: string[] = []; stub(same("mantle", "0x3b9aca00"), req);
    const r = await handleGasPrice({ chain: "mantle" });
    expect((r.receipt as any).gas_token_spot).toBeUndefined();
    expect(req.some(u => u.includes("coinbase"))).toBe(false);
  });
  it.each(Object.keys(RPCS))("%s: its three RPC URLs are distinct, so a 3-source quorum is three sources", async chain => {
    expect(new Set(RPCS[chain]).size).toBe(3);
    expect(new Set(RPCS[chain].map(u => new URL(u).hostname)).size).toBe(3);
    const req: string[] = []; stub(same(chain, "0x3b9aca00"), req);
    await handleGasPrice({ chain });
    const rpcReq = req.filter(u => !u.includes("coinbase") && RPCS[chain].includes(u));
    expect(new Set(rpcReq).size).toBe(3);
    expect(new Set(req.filter(u => !u.includes("coinbase")).map(u => new URL(u).hostname)).size).toBe(3);
  });
  it("mantle serves gas_price_gwei but no USD fee and says so", async () => {
    stub(same("mantle", "0x3b9aca00"));
    const r = await handleGasPrice({ chain: "mantle" });
    expect(r).toMatchObject({ chain: "mantle", gas_price_gwei: 1, transfer_fee_usd: null });
    expect(String(r.transfer_fee_usd_reason)).toContain("MNT");
    expect(String((r.limitations as string[]).join(" "))).toContain("USD transfer fee not given");
    expect(String(r.answer)).not.toContain("$null");
  });
  it("2-of-3 agreement serves the agreeing value on a new chain, a 3-way split refuses 502", async () => {
    const [a, b, c] = RPCS.linea;
    stub({ [a]: "0x3b9aca00", [b]: "0x3b9aca00", [c]: "0x77359400" });
    expect(await handleGasPrice({ chain: "linea" })).toMatchObject({ gas_price_gwei: 1 });
    stub({ [a]: "0x3b9aca00", [b]: "0x77359400", [c]: "0xb2d05e00" });
    await expect(handleGasPrice({ chain: "linea" })).rejects.toMatchObject({ status: 502, code: "QUORUM_DISAGREEMENT" });
  });
  it.each([
    ["optimism mainnet", "optimism"], ["op mainnet", "optimism"], ["OP", "optimism"], ["arbitrum one", "arbitrum"],
    ["base mainnet", "base"], ["ethereum mainnet", "ethereum"], ["mainnet", "ethereum"], ["eth", "ethereum"],
    ["matic", "polygon"], ["bnb", "bsc"], ["BNB Smart Chain", "bsc"], ["zkSync Era", "zksync-era"], ["zksync", "zksync-era"],
    ["Linea Mainnet", "linea"], ["scroll mainnet", "scroll"], ["mantle mainnet", "mantle"],
  ])("alias %s resolves to %s", async (alias, chain) => {
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes("api.coinbase.com")) return new Response(JSON.stringify({ data: { base: "X", currency: "USD", amount: "3000" } }));
      const body = JSON.parse(init?.body ?? "{}");
      if (body.method !== "eth_gasPrice") throw new Error("x");
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x3b9aca00" }));
    });
    expect((await handleGasPrice({ chain: alias })).chain).toBe(chain);
  });
  it.each(["celo", "gnosis", "blast", "solana", "Solana", "sui", "bitcoin", "base-goerli", "eip155:42220"])("%s is answered as a CHAIN_NOT_SERVED limitation with no fetch and no substituted data", async chain => {
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    const r: any = await handleGasPrice({ chain });
    expect(r).toMatchObject({ chain, gas_price_gwei: null, measured: false, reason_code: "CHAIN_NOT_SERVED", receipt_stored: false, verdict: "unverified", confidence: 0 });
    expect(String(r.answer)).toContain("linea"); expect(String(r.answer)).toContain("mantle"); expect(String(r.answer)).toContain("not served");
    expect(f).not.toHaveBeenCalled();
  });
  it("a hostile chain value is not echoed", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const r: any = await handleGasPrice({ chain: "x\n<script>" + "y".repeat(100) });
    expect(r.reason_code).toBe("CHAIN_NOT_SERVED");
    // neither the answer nor the chain field carries the caller's string: only the fixed phrase
    expect(r.chain).toBeNull();
    expect(String(r.answer)).not.toContain("script"); expect(String(r.answer)).not.toContain("yyyy");
    expect(String(r.answer)).toContain("the requested chain");
    expect(JSON.stringify(r)).not.toContain("script");
  });
  it("a named unserved chain is never the ethereum default; empty stays the disclosed default", async () => {
    stub({}); expect(await handleGasPrice({ chain: "solana" })).toMatchObject({ chain: "solana", gas_price_gwei: null, reason_code: "CHAIN_NOT_SERVED" });
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
      const u = String(url); if (u.includes("coinbase")) return new Response(JSON.stringify({ data: { amount: "3000" } }));
      const body = JSON.parse(init?.body ?? "{}"); if (body.method !== "eth_gasPrice") throw new Error("x");
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x3b9aca00" }));
    });
    expect(await handleGasPrice({ chain: "" })).toMatchObject({ chain: "ethereum" });
  });
});
