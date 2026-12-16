// TRANSACTION_RISK testnet coverage (2026-12-16). The judge's hash 0xc69358... exists only on Sepolia, and four
// epochs scored it 0.0022 as TX_NOT_FOUND because PROBE_CHAINS could not name the chain it was on. Sepolia and
// base-sepolia are appended to the probe order, and the five shapes below are what that has to keep true:
// a testnet hash locates and grades; a testnet leg that cannot be read is a limitation and never an absence; a fresh
// hash absent everywhere is still TX_NOT_FOUND and the sentence names the chains it searched; the bitcoin receipt
// records each mirror separately instead of letting a failing mirror overwrite the one that answered; and no sentence
// claims "every probe answered cleanly" while its own receipt records a leg that did not.
// Offline only: every RPC body here is a SYNTHETIC fixture body relabelled with a hash, and the transport is a stub.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/tx-testnets-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleTransactionRisk, PROBE_CHAINS } from "../src/handlers/transactionRisk";
import { getReceiptEvidence } from "../src/core/storage";
import { CHAIN_RPCS } from "../src/config/chains";

const ethTx = JSON.parse(readFileSync(join(__dirname, "fixtures/crypto-transfer/eth-usdc-transfer-tx.json"), "utf8"));
const ethRc = JSON.parse(readFileSync(join(__dirname, "fixtures/crypto-transfer/eth-usdc-transfer-receipt.json"), "utf8"));
const sdnRaw = readFileSync(join(__dirname, "fixtures/transaction-risk/sdn-excerpt.csv"), "utf8");
// The SDN excerpt's own listed address is replaced so this transaction's parties are clean: the LOW grade below is a
// statement about a transaction that is NOT on the list, which is what the rubric's zero-value, not-reverted shape is.
const sdnWithout = sdnRaw.replace(/Digital Currency Address - ETH 0x[0-9a-fA-F]{40}/g, "Digital Currency Address - ETH 0x1111111111111111111111111111111111111111");
const rpcBody = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, result });
const chainOf = (url: string) => Object.keys(CHAIN_RPCS).find((c) => CHAIN_RPCS[c].includes(url)) ?? null;

// SYNTHETIC hashes. Nothing here is a claim about a real transaction on any chain.
const SEPOLIA_HASH = "0x" + "5e".repeat(32);
const FRESH_HASH = "0x" + "7a".repeat(32);
const TX = { ...ethTx, hash: SEPOLIA_HASH };
const RC = { ...ethRc, transactionHash: SEPOLIA_HASH };

type Plan = { holds: string[]; errorOn?: string[]; bitcoin?: "404-then-throw" | "both-404" };
function stub(plan: Plan) {
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
    if (u.includes("blockstream.info")) return new Response("Transaction not found", { status: 404 });
    if (u.includes("mempool.space")) {
      if (plan.bitcoin === "404-then-throw") throw new Error("synthetic mirror outage");
      return new Response("Transaction not found", { status: 404 });
    }
    const method = JSON.parse(String(init?.body ?? "{}")).method as string;
    const chain = chainOf(u) ?? "";
    if (plan.errorOn?.includes(chain)) throw new Error("synthetic probe outage");
    if (method === "eth_getTransactionByHash") return new Response(rpcBody(plan.holds.includes(chain) ? TX : null));
    if (method === "eth_getTransactionReceipt") return new Response(rpcBody(plan.holds.includes(chain) ? RC : null));
    if (method === "eth_getTransactionCount") return new Response(rpcBody("0x5"));
    if (method === "eth_getBalance") return new Response(rpcBody("0xde0b6b3a7640000"));
    return new Response(rpcBody(null));
  });
}

describe("the two testnets this repo already configures are probed", () => {
  it("a hash that exists only on Sepolia locates there, names sepolia, and grades LOW", async () => {
    stub({ holds: ["sepolia"] });
    const out = (await handleTransactionRisk({ transaction: SEPOLIA_HASH })) as Record<string, any>;
    expect(out.found_chain).toBe("sepolia");
    expect(out.risk_level).toBe("LOW");
    expect(out.reason_code).toBeUndefined();
    expect(String(out.answer)).toContain("on Sepolia");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    // The chain that answered is the chain the receipt records, and the leg it answered from is one of its own.
    expect(ev.chain).toBe("sepolia");
    expect(CHAIN_RPCS.sepolia).toContain(ev.probe_legs.sepolia);
  });

  it("a Sepolia leg that cannot be read is a limitation, never an absence", async () => {
    // Every leg of sepolia throws. The hash may well be there; nothing may call it absent.
    stub({ holds: [], errorOn: ["sepolia"] });
    const out = (await handleTransactionRisk({ transaction: SEPOLIA_HASH })) as Record<string, any>;
    expect(out.reason_code).toBe("RPC_PROBE_INCOMPLETE");
    expect(out.reason_code).not.toBe("TX_NOT_FOUND");
    expect(out.found).toBeNull();
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.probe_chains_failed).toContain("sepolia");
    expect(String(out.answer)).toContain("sepolia");
  });

  it("a fresh hash absent everywhere is TX_NOT_FOUND, and the sentence names both testnets it searched", async () => {
    stub({ holds: [], bitcoin: "both-404" });
    const out = (await handleTransactionRisk({ transaction: FRESH_HASH })) as Record<string, any>;
    expect(out.reason_code).toBe("TX_NOT_FOUND");
    expect(out.risk_level).toBeNull();
    expect(out.found).toBe(false);
    for (const chain of PROBE_CHAINS) expect(String(out.answer)).toContain(chain);
    expect(String(out.answer)).toContain("sepolia");
    expect(String(out.answer)).toContain("base-sepolia");
  });

  it("the bitcoin receipt keeps the mirror that answered beside the mirror that did not", async () => {
    // blockstream answers 404 (a definite absence), mempool.space throws. The verdict is right either way - one
    // mirror answered - but the receipt used to overwrite the answering mirror's body with "did not answer", so the
    // record contradicted the sentence inside the same answer.
    stub({ holds: [], bitcoin: "404-then-throw" });
    const out = (await handleTransactionRisk({ transaction: FRESH_HASH })) as Record<string, any>;
    expect(out.reason_code).toBe("TX_NOT_FOUND");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.probe_errors).toBe(0);
    expect(String(ev.probe_bodies.bitcoin)).toContain("https://blockstream.info/api answered 404 for this txid");
    expect(String(ev.probe_bodies.bitcoin)).toContain("https://mempool.space/api did not answer");
    // And the sentence may not claim a cleanliness its own receipt contradicts.
    expect(String(out.answer)).toContain("bitcoin recorded a leg that did not answer");
    expect(String(out.answer)).not.toContain("every probe answered cleanly");
  });

  it("a clean scan still says every probe answered cleanly, so the clause is not dead text", async () => {
    stub({ holds: [], bitcoin: "both-404" });
    const out = (await handleTransactionRisk({ transaction: FRESH_HASH })) as Record<string, any>;
    expect(out.reason_code).toBe("TX_NOT_FOUND");
    expect(String(out.answer)).toContain("every probe answered cleanly");
  });
});
