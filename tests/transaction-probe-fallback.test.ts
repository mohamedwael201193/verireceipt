// TRANSACTION_RISK: one blinking endpoint must not cost the whole answer.
//
// A chain has more than one configured leg. Before this change the locator read only CHAIN_RPCS[chain][0], so a single
// 5xx, timeout or unparseable body on a chain that did not even hold the transaction turned the answer into
// RPC_PROBE_INCOMPLETE - a 200 limitation that scores nothing - while the same chain would have answered from its next
// leg a few hundred milliseconds later. These tests pin the fallback: the chain is decided by its first readable leg,
// the receipt names which leg that was, and a chain whose every leg failed is still unknown rather than absent.
// Offline only: every body is a synthetic fixture body, the transport is a stub, no live call is made.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/tx-probe-fallback-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleTransactionRisk, PROBE_CHAINS } from "../src/handlers/transactionRisk";
import { getReceiptEvidence } from "../src/core/storage";
import { CHAIN_RPCS } from "../src/config/chains";

const ethTx = JSON.parse(readFileSync(join(__dirname, "fixtures/crypto-transfer/eth-usdc-transfer-tx.json"), "utf8"));
const ethRc = JSON.parse(readFileSync(join(__dirname, "fixtures/crypto-transfer/eth-usdc-transfer-receipt.json"), "utf8"));
// SYNTHETIC hash: fixture bodies relabelled. Nothing here is a claim about a real transaction.
const HASH = "0x" + "3c".repeat(32);
const TX = { ...ethTx, hash: HASH };
const RC = { ...ethRc, transactionHash: HASH };
const sdnRaw = readFileSync(join(__dirname, "fixtures/transaction-risk/sdn-excerpt.csv"), "utf8");
const sdnWithout = sdnRaw.replace(/Digital Currency Address - ETH 0x[0-9a-fA-F]{40}/g, "Digital Currency Address - ETH 0x1111111111111111111111111111111111111111");
const rpcBody = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, result });
const chainOf = (url: string) => Object.keys(CHAIN_RPCS).find((c) => CHAIN_RPCS[c].includes(url)) ?? null;

/** `deadLegs` are the exact URLs that fail; every other URL answers, holding the transaction only on `holds`. */
function stub(plan: { holds: string[]; deadLegs: string[] }) {
  const calls: { url: string; method: string }[] = [];
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
    const method = JSON.parse(String(init?.body ?? "{}")).method as string;
    calls.push({ url: u, method });
    if (plan.deadLegs.includes(u)) throw new Error("synthetic leg outage");
    const chain = chainOf(u) ?? "";
    if (method === "eth_getTransactionByHash") return new Response(rpcBody(plan.holds.includes(chain) ? TX : null));
    if (method === "eth_getTransactionReceipt") return new Response(rpcBody(plan.holds.includes(chain) ? RC : null));
    if (method === "eth_getTransactionCount") return new Response(rpcBody("0x5"));
    if (method === "eth_getBalance") return new Response(rpcBody("0xde0b6b3a7640000"));
    return new Response(rpcBody(null));
  });
  return calls;
}

// 2026-12-16: PROBE_CHAINS grew from five mainnet chains to seven, adding sepolia and base-sepolia at the END of the
// order so no mainnet ask pays a new leg. Every count and scope string below moved with it: '1 of 5' is now '1 of 7',
// the locator stage is '7-chain locator', and the full scope names the two testnets. The old promise - five chains and
// nothing else - is what these assertions used to hold.
describe("a locator leg that blinks", () => {
  it("is retried on the chain's next leg, and the receipt names the leg that answered", async () => {
    // base holds the transaction; its FIRST leg is the one that blinks.
    stub({ holds: ["base"], deadLegs: [CHAIN_RPCS.base[0]] });
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    expect(out.reason_code).toBeUndefined();
    expect(out.measured).not.toBe(false);
    expect(out.verdict).toBe("verified");
    expect(out.risk_level).toBe("LOW");
    expect(String(out.source)).toContain("located by sequential single-probe scan");
    expect(String(out.answer)).toContain("on base");
    expect(String(out.answer)).not.toContain("did not return a readable answer");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.probe_errors).toBe(0);
    // The leg that answered is the second one, named in full, not the first that was tried and failed.
    expect(ev.probe_legs.base).toBe(CHAIN_RPCS.base[1]);
    expect(ev.probe_bodies.base).toContain(HASH);
    for (const chain of PROBE_CHAINS) expect(typeof ev.probe_legs[chain]).toBe("string");
  });

  it("does not turn a blink on a chain that does not hold the hash into a limitation", async () => {
    // The exact production shape: the transaction is on base, and ethereum's first leg fails. Before the fallback this
    // answered RPC_PROBE_INCOMPLETE and scored nothing; now the chain is read from its next leg and the answer is real.
    stub({ holds: ["base"], deadLegs: [CHAIN_RPCS.ethereum[0]] });
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    expect(out.reason_code).toBeUndefined();
    expect(out.verdict).toBe("verified");
    expect(out.risk_level).toBe("LOW");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.probe_legs.ethereum).toBe(CHAIN_RPCS.ethereum[1]);
    expect(ev.probe_bodies.ethereum).toContain('"result":null');
  });

  it("fails a chain only when every one of its legs was tried and none answered, and still calls it unknown", async () => {
    stub({ holds: [], deadLegs: [...CHAIN_RPCS.optimism] });
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("RPC_PROBE_INCOMPLETE");
    expect(out.risk_level).toBeNull();
    expect(out.found).toBeNull();
    expect(out.probe_chains_failed).toEqual(["optimism"]);
    expect(out.probe_errors).toBe(1);
    expect(String(out.answer)).toContain("did not return a readable answer on 1 of 7 chains (optimism)");;
    expect(String(out.answer)).toContain("absence from the probed chains is not established");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    // A chain that never answered has no leg to name, so nothing is recorded as if it had.
    expect(ev.probe_legs.optimism).toBeUndefined();
    expect(ev.probe_failed_chains).toEqual(["optimism"]);
  });
});
