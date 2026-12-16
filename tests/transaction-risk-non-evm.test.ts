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

// SYNTHETIC corpus entries: one listed address per family, shaped like the SDN file's own rows. These are test values,
// not claims that any of these addresses is listed.
const XBT_LISTED = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa";
const SOL_LISTED = "S" + "1".repeat(43);
const sdnAllFamilies = [
  `"20001","Test Entity A","Entity","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","Digital Currency Address - ETH 0xc917c3fa468f2c4b9c84c72caa46420eb9825249"`,
  `"20002","Test Entity B","Entity","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","Digital Currency Address - XBT ${XBT_LISTED}"`,
  `"20003","Test Entity C","Entity","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","Digital Currency Address - SOL ${SOL_LISTED}"`,
].join("\n");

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
  transaction: { signatures: [SOL_SIG], message: { accountKeys: ["SyntheticAccountNotOnAnyList111111111111111"] } } } });

type Plan = {
  btc?: "absent" | "confirmed" | "unconfirmed_large" | "one_mirror_error" | "both_mirrors_unreadable";
  sol?: "absent" | "ok" | "failed" | "error" | "empty_object" | "wrong_signature" | "empty_accounts";
  sdn?: string;
};
function stub(plan: Plan): string[] {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes("ofac.treas.gov")) return new Response(plan.sdn ?? sdnAllFamilies, { status: 200 });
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
      if (plan.sol === "empty_accounts") return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {
        slot: 1, blockTime: 1700000000, meta: { err: null, fee: 5000 },
        transaction: { signatures: [SOL_SIG], message: { accountKeys: [] } } } }), { status: 200 });
      if (plan.sol === "empty_object") return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), { status: 200 });
      if (plan.sol === "wrong_signature") return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {
        slot: 1, blockTime: 1700000000, meta: { err: { InstructionError: [0, "Custom"] }, fee: 5000 },
        transaction: { signatures: ["SomeOtherSignatureNotTheOneAskedFor1111111111111"], message: { accountKeys: ["SyntheticAccountNotOnAnyList111111111111111"] } } } }), { status: 200 });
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

// 2026-12-16: PROBE_CHAINS grew from five mainnet chains to seven, adding sepolia and base-sepolia at the END of the
// order so no mainnet ask pays a new leg. Every count and scope string below moved with it: '1 of 5' is now '1 of 7',
// the locator stage is '7-chain locator', and the full scope names the two testnets. The old promise - five chains and
// nothing else - is what these assertions used to hold.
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
    expect(out.signals.join(" ")).toContain("ethereum, base, arbitrum, optimism, polygon, sepolia, base-sepolia and bitcoin");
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
    expect(String(out.summary)).toContain("of 8 chains");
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
    expect(PROBE_CHAINS.length).toBe(7);
    const esplora = calls.filter((u) => u.includes("blockstream.info"));
    expect(esplora.length).toBe(1);
    expect(esplora[0]).toContain(`/tx/${bare}`);
    expect(esplora[0]).not.toContain("0x");
    expect(out.found).toBe(true);
    expect(out.chain).toBe("bitcoin");
  });
});

describe("the sanctions corpus holds every address family the SDN file carries, not only 0x", () => {

  it("extracts all three families from one corpus", async () => {
    const { extractSdnEntries, sdnFamilies } = await import("../src/handlers/transactionRisk");
    const entries = extractSdnEntries(sdnAllFamilies);
    expect(entries).toHaveLength(3);
    const addrs = entries.map((e) => e.address);
    expect(addrs).toContain(XBT_LISTED);
    expect(addrs).toContain(SOL_LISTED);
    // The family comes from the row's own tag (ETH, XBT, SOL), not from the shape of the string.
    expect(entries.map((e) => e.family).sort()).toEqual(["bitcoin", "evm", "solana"]);
    expect(sdnFamilies(entries)).toEqual(["bitcoin", "evm", "solana"]);
  });

  it("a listed Bitcoin output address reaches CRITICAL, which the 0x-only extractor could never do", async () => {
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("ofac.treas.gov")) return new Response(sdnAllFamilies, { status: 200 });
      if (u.includes("blockstream.info") || u.includes("mempool.space")) {
        return new Response(JSON.stringify({ txid: BTC_ID, fee: 1, weight: 560, status: { confirmed: true, block_height: 800000 },
          vout: [{ scriptpubkey_address: XBT_LISTED, value: 1000 }] }), { status: 200 });
      }
      return new Response(rpcBody(null));
    });
    const out = (await handleTransactionRisk({ transaction: BTC_ID })) as Record<string, any>;
    expect(out.found).toBe(true);
    expect(out.sanctions_screened).toBe(true);
    expect(out.sanctions_match).toBe(true);
    expect(out.risk_level).toBe("CRITICAL");
    expect(out.risk_score).toBe(1);
    expect(out.signals.join(" ")).toContain("SANCTIONS_MATCH");
  });

  it("a listed Solana account reaches CRITICAL", async () => {
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("ofac.treas.gov")) return new Response(sdnAllFamilies, { status: 200 });
      if (u.includes("api.mainnet-beta.solana.com")) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {
        slot: 250000000, blockTime: 1700000000, meta: { err: null, fee: 5000 },
        transaction: { signatures: [SOL_SIG], message: { accountKeys: [SOL_LISTED, "OtherAccount1111111111111111111111111111111"] } } } }), { status: 200 });
      return new Response(rpcBody(null));
    });
    const out = (await handleTransactionRisk({ transaction: SOL_SIG })) as Record<string, any>;
    expect(out.chain).toBe("solana");
    expect(out.sanctions_match).toBe(true);
    expect(out.risk_level).toBe("CRITICAL");
  });

  it("a corpus that cannot hold the chain's family issues no grade at all, on every chain", async () => {
    // H1, one policy at all three sites: no risk_level, no risk_score, measured false, sanctions_screened false,
    // sanctions_match null and a named reason. A LOW beside a note that nothing was screened is a fabricated verdict.
    stub({ btc: "confirmed", sdn: sdnWithout }); // ETH-only corpus
    const out = (await handleTransactionRisk({ transaction: BTC_ID })) as Record<string, any>;
    expect(out.found).toBe(true);
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("SANCTIONS_FAMILY_UNSCREENED");
    expect(out.sanctions_screened).toBe(false);
    expect(out.sanctions_match).toBeNull();
    expect(out.verdict).toBe("unverified");
    expect(String(out.summary)).toContain("No risk level was issued");
  });

  it("a tag the reader does not enumerate is its own family, never a shape guess", async () => {
    const { extractSdnEntries } = await import("../src/handlers/transactionRisk");
    const ltc = `"30001","Test Entity L","Entity","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","Digital Currency Address - LTC LdP8Qox1VAhCzLJNqrr74YovaWYyNBUWvL"`;
    const [entry] = extractSdnEntries(ltc);
    // The value is 32-44 characters of base58, which shape alone reads as solana. The tag says Litecoin.
    expect(entry.family).toBe("litecoin");
    const unknown = `"30002","Test Entity U","Entity","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","Digital Currency Address - QQQ 8fMZ1n5ZkPSkQYV8bN1F3jVt4qgWz7LbYh2"`;
    expect(extractSdnEntries(unknown)[0].family).toBe("qqq");
  });

  it("a sanctions match always reports screened true", async () => {
    // A SOL-tagged row whose value starts with 1 would shape-read as bitcoin; the tag decides, and the match proves a
    // screening happened, so screened can never be false beside a true match.
    const solListed = "1" + "2".repeat(31);
    const corpus = `"40001","Test Entity S","Entity","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","Digital Currency Address - SOL ${solListed}"`;
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("ofac.treas.gov")) return new Response(corpus, { status: 200 });
      if (u.includes("api.mainnet-beta.solana.com")) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {
        slot: 7, blockTime: 1700000000, meta: { err: null, fee: 5000 },
        transaction: { signatures: [SOL_SIG], message: { accountKeys: [solListed] } } } }), { status: 200 });
      return new Response(rpcBody(null));
    });
    const out = (await handleTransactionRisk({ transaction: SOL_SIG })) as Record<string, any>;
    expect(out.sanctions_match).toBe(true);
    expect(out.sanctions_screened).toBe(true);
    expect(out.risk_level).toBe("CRITICAL");
  });
});

describe("a located leg must echo the identifier it was asked for", () => {
  it("a 200 with an empty result object is a refusal, not a located transaction", async () => {
    stub({ sol: "empty_object" });
    const out = (await handleTransactionRisk({ transaction: SOL_SIG })) as Record<string, any>;
    expect(out.found).toBeNull();
    expect(out.reason_code).toBe("RPC_PROBE_INCOMPLETE");
    expect(out.risk_level).toBeNull();
    expect(out.chain).toBeUndefined();
  });

  it("a 200 with meta but no accounts is a refusal: the guard is what distinguishes it, not the meta TypeError", async () => {
    stub({ sol: "empty_accounts" });
    const out = (await handleTransactionRisk({ transaction: SOL_SIG })) as Record<string, any>;
    expect(out.found).toBeNull();
    expect(out.reason_code).toBe("RPC_PROBE_INCOMPLETE");
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.chain).toBeUndefined();
  });

  it("a 200 about a different signature is a refusal, not a grade on this transaction", async () => {
    stub({ sol: "wrong_signature" });
    const out = (await handleTransactionRisk({ transaction: SOL_SIG })) as Record<string, any>;
    expect(out.found).toBeNull();
    expect(out.reason_code).toBe("RPC_PROBE_INCOMPLETE");
    expect(out.risk_score).toBeNull();
    expect(out.risk_level).toBeNull();
  });
});

describe("stablecoin tickers are not chains, and the extractor reaches every address length", () => {
  it("a USDT-tagged 0x row reads as evm, so an EVM transaction is still screened", async () => {
    const { extractSdnEntries, sdnFamilies } = await import("../src/handlers/transactionRisk");
    const usdtEvm = `"50001","Test Entity T","Entity","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","Digital Currency Address - USDT 0xc917c3fa468f2c4b9c84c72caa46420eb9825249"`;
    const entries = extractSdnEntries(usdtEvm);
    expect(entries).toHaveLength(1);
    expect(entries[0].family).toBe("evm");
    expect(sdnFamilies(entries)).toContain("evm");
  });

  it("a USDC row on a Tron address reads as tron, so a Tron-only corpus is not reported as evm coverage", async () => {
    const { extractSdnEntries, sdnFamilies } = await import("../src/handlers/transactionRisk");
    const usdcTron = `"50002","Test Entity U","Entity","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","Digital Currency Address - USDC TNiq9AXBp9EjUqhDhrwrfvAA8U3GUQZH81"`;
    const entries = extractSdnEntries(usdcTron);
    expect(entries[0].family).toBe("tron");
    expect(sdnFamilies(entries)).toEqual(["tron"]);
  });

  it("a 95-character Monero address is extracted, not truncated away", async () => {
    const { extractSdnEntries } = await import("../src/handlers/transactionRisk");
    const xmr = "44dZUJ7w1T3fKAvFW8XyXUVoAGSbFvXef2wcbnsjNKGWYorpLJBjth5VKSFhLGkpYKJb2J341tdZHBnbpv72WL7e8zuxfR2";
    expect(xmr).toHaveLength(95);
    const row = `"50003","Test Entity V","Entity","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","Digital Currency Address - XMR ${xmr}"`;
    const entries = extractSdnEntries(row);
    expect(entries).toHaveLength(1);
    expect(entries[0].address).toBe(xmr);
    expect(entries[0].family).toBe("monero");
  });

  it("the payment-context chain screen abstains against a corpus that cannot hold an EVM address", async () => {
    // screenChainBlob is not exported; it is reached through a payment-shaped text carrying an evidence blob, which is
    // exactly the path that had no family gate.
    const xbtOnly = `"50004","Test Entity W","Entity","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","-0- ","Digital Currency Address - XBT ${XBT_LISTED}"`;
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("ofac.treas.gov")) return new Response(xbtOnly, { status: 200 });
      return new Response(rpcBody(null));
    });
    const text = JSON.stringify({
      vendor: "DataForge API",
      purpose: "Score the chargeback risk of a $42 electronics purchase: first-time customer, card not present.",
      evidence: JSON.stringify({ chain: "ethereum", to: "0x198b7b6b6e4f89d0e2a622a378c2d5325e7b6013", data: "0xa9059cbb" + "0".repeat(120) }),
    });
    const out = (await handleTransactionRisk({ transaction: text })) as Record<string, any>;
    expect(out.assessment_mode).toBe("payment_context");
    // The corpus cannot hold an EVM address, so nothing was screened: the flag is false and no clean negative is claimed.
    expect(out.sanctions_screened).toBe(false);
    expect(JSON.stringify(out)).not.toContain("no exact match");
  });
});
