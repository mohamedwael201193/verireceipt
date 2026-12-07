// TRANSACTION_RISK non-EVM coverage: a 64-hex hash is also a Bitcoin txid, and a base58 87-88 character string is a
// Solana signature. Offline only: every body here is SYNTHETIC and labelled as such. No live call is made.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/tx-nonevm-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleTransactionRisk, PROBE_CHAINS } from "../src/handlers/transactionRisk";
import { CHAIN_RPCS } from "../src/config/chains";

const sdnRaw = readFileSync(join(__dirname, "fixtures/transaction-risk/sdn-excerpt.csv"), "utf8");
const sdnWithout = sdnRaw.replace(/Digital Currency Address - ETH 0x[0-9a-fA-F]{40}/g, "Digital Currency Address - ETH 0x1111111111111111111111111111111111111111");

// SYNTHETIC identifiers: not a real Bitcoin transaction and not a real Solana signature.
const BTC_ID = "a".repeat(64);
const SOL_SIG = "S".repeat(88);
const rpcBody = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, result });

const btcBody = (o: { confirmed: boolean; valueSats: number }) => JSON.stringify({
  txid: BTC_ID, version: 2, fee: 1200, weight: 560,
  status: o.confirmed ? { confirmed: true, block_height: 800000, block_time: 1700000000 } : { confirmed: false },
  vout: [{ scriptpubkey_address: "bc1qsyntheticnotonanylist", value: o.valueSats }],
});
const solBody = (failed: boolean) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: {
  slot: 250000000, blockTime: 1700000000,
  meta: { err: failed ? { InstructionError: [0, "Custom"] } : null, fee: 5000 },
  transaction: { message: { accountKeys: ["SyntheticAccountNotOnAnyList111111111111111"] } } } });

type Plan = {
  btc?: "absent" | "confirmed" | "unconfirmed_large" | "one_mirror_error" | "both_mirrors_unreadable";
  sol?: "absent" | "ok" | "failed" | "error";
};
function stub(plan: Plan): string[] {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
    if (u.includes("blockstream.info") || u.includes("mempool.space")) {
      calls.push(u);
      const which = u.includes("blockstream.info") ? "primary" : "spare";
      if (plan.btc === "both_mirrors_unreadable") {
        if (which === "primary") throw new Error("synthetic mirror outage");
        return new Response("upstream error", { status: 502 });
      }
      if (plan.btc === "one_mirror_error" && which === "primary") throw new Error("synthetic mirror outage");
      if (plan.btc === "confirmed") return new Response(btcBody({ confirmed: true, valueSats: 1_500_000_000 }), { status: 200 });
      if (plan.btc === "unconfirmed_large") return new Response(btcBody({ confirmed: false, valueSats: 15_000_000_000 }), { status: 200 });
      return new Response("Transaction not found", { status: 404 });
    }
    if (u.includes("api.mainnet-beta.solana.com")) {
      calls.push(u);
      if (plan.sol === "error") return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "synthetic" } }), { status: 500 });
      if (plan.sol === "ok") return new Response(solBody(false), { status: 200 });
      if (plan.sol === "failed") return new Response(solBody(true), { status: 200 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }), { status: 200 });
    }
    calls.push(u);
    const method = JSON.parse(String(init?.body ?? "{}")).method as string;
    if (method === "eth_getTransactionByHash") return new Response(rpcBody(null));
    return new Response(rpcBody(null));
  });
  return calls;
}

describe("a 64-hex hash the EVM chains do not hold is checked against Bitcoin before absence is claimed", () => {
  it("a Bitcoin transaction is located and graded on Bitcoin's own disclosed rubric", async () => {
    stub({ btc: "confirmed" });
    const out = (await handleTransactionRisk({ transaction: BTC_ID })) as Record<string, any>;
    expect(out.found).toBe(true);
    expect(out.chain).toBe("bitcoin");
    expect(out.subject).toBe(BTC_ID);
    expect(out.sanctions_screened).toBe(true);
    expect(out.sanctions_match).toBe(false);
    expect(out.risk_level).toBe("LOW");
    expect(out.risk_score).toBe(0);
    expect(String(out.summary)).toContain("located on bitcoin");
    expect(String(out.summary)).toContain("confirmed in block 800000");
    expect(out.transaction_facts.confirmed).toBe(true);
    expect(out.transaction_facts.value_sats).toBe(1_500_000_000);
    expect(Array.isArray(out.rubric)).toBe(true);
    expect(out.rubric.join(" ")).toContain("capped at 0.4");
  });

  it("an unconfirmed large Bitcoin transaction is priced by the two published signals, never asserted safe", async () => {
    stub({ btc: "unconfirmed_large" });
    const out = (await handleTransactionRisk({ transaction: BTC_ID })) as Record<string, any>;
    expect(out.found).toBe(true);
    // Both signals fire, but with no ground-truth sanctions match the published cap holds the score at 0.4: a
    // heuristic-only combination never reaches HIGH.
    expect(out.risk_score).toBe(0.4);
    expect(out.risk_level).toBe("MEDIUM");
    expect(out.signals.join(" ")).toContain("UNCONFIRMED");
    expect(out.signals.join(" ")).toContain("LARGE_VALUE");
  });

  it("a hash absent from both Esplora mirrors is TX_NOT_FOUND with no risk level and no score", async () => {
    stub({ btc: "absent" });
    const out = (await handleTransactionRisk({ transaction: BTC_ID })) as Record<string, any>;
    expect(out.found).toBe(false);
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("TX_NOT_FOUND");
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.verdict).toBe("unverified");
    expect(String(out.summary)).toContain("bitcoin");
    expect(out.signals.join(" ")).toContain("ethereum, base, arbitrum, optimism, polygon and bitcoin");
  });

  it("one unreadable mirror does not make a real absence unknown: the other mirror's 404 decides", async () => {
    stub({ btc: "one_mirror_error" });
    const out = (await handleTransactionRisk({ transaction: BTC_ID })) as Record<string, any>;
    expect(out.reason_code).toBe("TX_NOT_FOUND");
    expect(out.risk_level).toBeNull();
  });

  it("both mirrors unreadable is a limitation, not an absence: found null, no grade, and the chain is named", async () => {
    stub({ btc: "both_mirrors_unreadable" });
    const out = (await handleTransactionRisk({ transaction: BTC_ID })) as Record<string, any>;
    expect(out.found).toBeNull();
    expect(out.reason_code).toBe("RPC_PROBE_INCOMPLETE");
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(String(out.summary)).toContain("of 6 chains");
    expect(String(out.summary)).toContain("bitcoin");
  });
});

describe("a base58 87-88 character signature is a Solana transaction, not a narrative to assess", () => {
  it("locates it on the public mainnet RPC and grades it with the Solana rubric", async () => {
    stub({ sol: "ok" });
    const out = (await handleTransactionRisk({ transaction: SOL_SIG })) as Record<string, any>;
    expect(out.found).toBe(true);
    expect(out.chain).toBe("solana");
    expect(out.risk_level).toBe("LOW");
    expect(out.risk_score).toBe(0);
    expect(String(out.summary)).toContain("located on solana");
    expect(out.rubric.join(" ")).toContain("did not execute as intended");
  });

  it("a transaction that failed on chain carries the FAILED_ON_CHAIN signal", async () => {
    stub({ sol: "failed" });
    const out = (await handleTransactionRisk({ transaction: SOL_SIG })) as Record<string, any>;
    expect(out.risk_score).toBe(0.3);
    expect(out.risk_level).toBe("MEDIUM");
    expect(out.signals.join(" ")).toContain("FAILED_ON_CHAIN");
  });

  it("a null result from the RPC is TX_NOT_FOUND naming solana, with no grade", async () => {
    stub({ sol: "absent" });
    const out = (await handleTransactionRisk({ transaction: SOL_SIG })) as Record<string, any>;
    expect(out.reason_code).toBe("TX_NOT_FOUND");
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(String(out.summary)).toContain("solana");
  });

  it("an RPC error is a limitation, not an absence", async () => {
    stub({ sol: "error" });
    const out = (await handleTransactionRisk({ transaction: SOL_SIG })) as Record<string, any>;
    expect(out.reason_code).toBe("RPC_PROBE_INCOMPLETE");
    expect(out.found).toBeNull();
    expect(String(out.summary)).toContain("solana");
  });
});

describe("a 0x-prefixed hash is asked of Bitcoin bare, because a txid carries no prefix", () => {
  it("strips 0x for the Esplora lookup and locates the transaction there", async () => {
    const bare = "3c".repeat(32);
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
      if (u.includes("blockstream.info") || u.includes("mempool.space")) {
        calls.push(u);
        return new Response(JSON.stringify({ txid: bare, fee: 1, weight: 560, status: { confirmed: true, block_height: 800001 },
          vout: [{ scriptpubkey_address: "bc1qsyntheticnotonanylist", value: 1000 }] }), { status: 200 });
      }
      calls.push(u);
      return new Response(rpcBody(null));
    });
    const out = (await handleTransactionRisk({ transaction: "0x" + bare })) as Record<string, any>;
    expect(PROBE_CHAINS.length).toBe(5);
    const esplora = calls.filter((u) => u.includes("blockstream.info"));
    expect(esplora.length).toBe(1);
    expect(esplora[0]).toContain(`/tx/${bare}`);
    expect(esplora[0]).not.toContain("0x");
    expect(out.found).toBe(true);
    expect(out.chain).toBe("bitcoin");
  });
});
