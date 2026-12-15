import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const dir = mkdtempSync("/tmp/gas-block-height-");
process.env.SQLITE_PATH = join(dir, "receipts.sqlite");
import { handleGasPrice } from "../src/handlers/gasPrice";
import { CHAIN_RPCS } from "../src/config/chains";

afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

const ETH: string[] = CHAIN_RPCS.ethereum; // 3 legs

interface Leg {
  price: string | "throw";
  height: string | "throw";
}

/** Each leg answers its own price and its own block height, so a split in value can be told apart from a split in time. */
function stubLegs(legs: Record<string, Leg>): { url: string; method: string }[] {
  const calls: { url: string; method: string }[] = [];
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes("api.coinbase.com")) {
      return new Response(JSON.stringify({ data: { base: "ETH", currency: "USD", amount: "3000" } }));
    }
    const body = JSON.parse(init?.body ?? "{}") as { id?: number; method?: string };
    const method = String(body.method);
    calls.push({ url: u, method });
    const leg = legs[u];
    if (!leg) throw new Error(`unexpected leg ${u}`);
    if (method === "eth_blockNumber") {
      if (leg.height === "throw") throw new Error("height unavailable");
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: leg.height }));
    }
    if (method !== "eth_gasPrice") throw new Error("method not served");
    if (leg.price === "throw") throw new Error("leg down");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: leg.price }));
  });
  return calls;
}

describe("gas quorum resolves a split by block height before another round", () => {
  it("two legs at block H decide the fee; one leg two blocks behind neither forces a re-poll nor wins", async () => {
    const calls = stubLegs({
      [ETH[0]]: { price: "0x77359400", height: "0x2000" }, // 2 gwei at H = 8192
      [ETH[1]]: { price: "0x77359400", height: "0x2000" }, // 2 gwei at H
      [ETH[2]]: { price: "0x3b9aca00", height: "0x1ffe" }, // 1 gwei at H-2 = 8190
    });
    const out = await handleGasPrice({ chain: "ethereum" });
    expect(out.gas_price_gwei).toBe(2);
    expect(out.verdict).toBe("verified");
    const votes = (out.receipt as { quorum_votes: string }).quorum_votes;
    expect(votes).toContain("block 8192");
    expect(votes).toContain("one source was at an earlier height");
    expect(String((out.limitations as string[]).join(" "))).toContain("2 of 3 sources agreed at block 8192");
    // Resolved on the first round: three legs asked for a price, no second round.
    expect(calls.filter((c) => c.method === "eth_gasPrice")).toHaveLength(3);
  }, 20000);

  it("a split at one single height is answered unmeasured, never guessed", async () => {
    stubLegs({
      [ETH[0]]: { price: "0x3b9aca00", height: "0x2000" },
      [ETH[1]]: { price: "0x77359400", height: "0x2000" },
      [ETH[2]]: { price: "0xb2d05e00", height: "0x2000" },
    });
    const out = await handleGasPrice({ chain: "ethereum" });
    expect(out.gas_price_gwei).toBeNull();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("QUORUM_DISAGREEMENT");
    expect(out.data_status).toBe("upstream_unavailable");
    expect(out.verdict).toBe("unverified");
    expect((out.receipt as { quorum_votes: unknown }).quorum_votes).toBeNull();
    expect(String(out.answer)).toContain("no two agreed on a value");
    expect(String(out.answer)).toContain("Every source that reported a block height was at block 8192");
  }, 20000);

  it("a leg that cannot report a height is not treated as height zero and cannot decide the answer alone", async () => {
    stubLegs({
      [ETH[0]]: { price: "0x3b9aca00", height: "0x2000" },
      [ETH[1]]: { price: "0x77359400", height: "throw" },
      [ETH[2]]: { price: "0xb2d05e00", height: "throw" },
    });
    const out = await handleGasPrice({ chain: "ethereum" });
    expect(out.gas_price_gwei).toBeNull();
    expect(out.reason_code).toBe("QUORUM_DISAGREEMENT");
  }, 20000);

  it("an older agreement is served and a newer single-source reading is named, not substituted", async () => {
    stubLegs({
      [ETH[0]]: { price: "0x3b9aca00", height: "0x1ffe" }, // 1 gwei at H-2
      [ETH[1]]: { price: "0x3b9aca00", height: "0x1ffe" }, // 1 gwei at H-2
      [ETH[2]]: { price: "0x77359400", height: "0x2000" }, // 2 gwei at H, one source
    });
    const out = await handleGasPrice({ chain: "ethereum" });
    expect(out.gas_price_gwei).toBe(1);
    const votes = (out.receipt as { quorum_votes: string }).quorum_votes;
    expect(votes).toContain("2/3 sources agreed at block 8190");
    expect(votes).toContain("one source at block 8192 read 2 gwei");
  }, 20000);

  it("an older agreement stands when the newest block holds the same value", async () => {
    stubLegs({
      [ETH[0]]: { price: "0x77359400", height: "0x1ffe" },
      [ETH[1]]: { price: "0x77359400", height: "0x1ffe" },
      [ETH[2]]: { price: "0x77359400", height: "0x2000" },
    });
    const out = await handleGasPrice({ chain: "ethereum" });
    expect(out.gas_price_gwei).toBe(2);
    expect((out.receipt as { quorum_votes: string }).quorum_votes).toBe(
      "3/3 sources agreed at block 8192; 2 sources were at earlier heights",
    );
  }, 20000);

  it("one leg reporting a height does not turn an agreement between height-unknown legs into a refusal", async () => {
    stubLegs({
      [ETH[0]]: { price: "0x3b9aca00", height: "0x2000" }, // 1 gwei, only leg that reports a height
      [ETH[1]]: { price: "0x77359400", height: "throw" }, // 2 gwei, height unknown
      [ETH[2]]: { price: "0x77359400", height: "throw" }, // 2 gwei, height unknown
    });
    const out = await handleGasPrice({ chain: "ethereum" });
    expect(out.gas_price_gwei).toBe(2);
    expect((out.receipt as { quorum_votes: string }).quorum_votes).toBe("2/3 sources agreed");
  }, 20000);

  it("a height answer that is really a fee is not read as a block number", async () => {
    stubLegs({
      // Two hosts answer the height question with a fee-sized number, and the third with a larger one: read as
      // heights, the third would look newest and alone, and an agreement two legs share would be thrown away.
      [ETH[0]]: { price: "0x77359400", height: "0x3b9aca00" },
      [ETH[1]]: { price: "0x77359400", height: "0x3b9aca00" },
      [ETH[2]]: { price: "0x3b9aca00", height: "0xb2d05e00" },
    });
    const out = await handleGasPrice({ chain: "ethereum" });
    expect(out.gas_price_gwei).toBe(2);
    expect((out.receipt as { quorum_votes: string }).quorum_votes).toBe("2/3 sources agreed");
  }, 20000);

  it("a failed height read does not drop a leg that agrees on the price", async () => {
    stubLegs({
      [ETH[0]]: { price: "0x77359400", height: "0x2000" },
      [ETH[1]]: { price: "0x77359400", height: "throw" },
      [ETH[2]]: { price: "0x3b9aca00", height: "throw" },
    });
    const out = await handleGasPrice({ chain: "ethereum" });
    expect(out.gas_price_gwei).toBe(2);
    expect((out.receipt as { quorum_votes: string }).quorum_votes).toBe("2/3 sources agreed");
  }, 20000);
});
