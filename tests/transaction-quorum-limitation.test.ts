// TRANSACTION_RISK: the 2-of-N quorum leg is a measurement, so its failure is a limitation answer, not a 5xx.
// Before this, gradeHashOnChain caught only TX_NOT_FOUND from transactionQuorum, rethrew everything else, and had
// no catch at all around receiptQuorum - so an unreachable or disagreeing quorum, a missing receipt and a block
// mismatch all left as non-2xx, which the node counts as no answer for the epoch.
// Offline only: every body is a synthetic fixture body and the transport is a stub.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/tx-quorum-lim-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleTransactionRisk, PROBE_CHAINS } from "../src/handlers/transactionRisk";
import { getReceiptEvidence } from "../src/core/storage";
import { CHAIN_RPCS } from "../src/config/chains";

const ethTx = JSON.parse(readFileSync(join(__dirname, "fixtures/crypto-transfer/eth-usdc-transfer-tx.json"), "utf8"));
const ethRc = JSON.parse(readFileSync(join(__dirname, "fixtures/crypto-transfer/eth-usdc-transfer-receipt.json"), "utf8"));
// SYNTHETIC hash: fixture bodies relabelled, nothing here is a claim about a real transaction.
const HASH = "0x" + "3c".repeat(32);
const TX = { ...ethTx, hash: HASH };
const RC = { ...ethRc, transactionHash: HASH };
const sdnRaw = readFileSync(join(__dirname, "fixtures/transaction-risk/sdn-excerpt.csv"), "utf8");
const sdnWithout = sdnRaw.replace(/Digital Currency Address - ETH 0x[0-9a-fA-F]{40}/g, "Digital Currency Address - ETH 0x1111111111111111111111111111111111111111");
const rpcBody = (result: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, result });
const chainOf = (url: string) => Object.keys(CHAIN_RPCS).find((c) => CHAIN_RPCS[c].includes(url)) ?? null;

type Mode = "tx-unreachable" | "tx-disagreement" | "tx-not-found" | "receipt-unreachable" | "receipt-missing" | "block-mismatch";
/** The locator calls eth_getTransactionByHash once per chain, in PROBE_CHAINS order; every later call on the located
 * chain is the 2-of-N quorum. Count per chain so the locator and the quorum can be given different answers. */
function stub(mode: Mode) {
  const seen: Record<string, number> = {};
  // A disagreement needs mutually incompatible bodies, one per leg: same hash, different mined block.
  let leg = 0;
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
    const method = JSON.parse(String(init?.body ?? "{}")).method as string;
    const chain = chainOf(u) ?? "";
    if (chain !== "base") return new Response(rpcBody(null));
    seen[chain] = (seen[chain] ?? 0) + 1;
    const locating = seen[chain] === 1 && method === "eth_getTransactionByHash";
    if (locating) return new Response(rpcBody(TX));
    if (method === "eth_getTransactionByHash") {
      if (mode === "tx-unreachable") throw new Error("synthetic quorum outage");
      if (mode === "tx-disagreement") {
        leg += 1;
        return new Response(rpcBody({ ...TX, blockHash: "0x" + String(leg % 10).repeat(64) }));
      }
      return new Response(rpcBody(mode === "tx-not-found" ? null : TX));
    }
    if (method === "eth_getTransactionReceipt") {
      if (mode === "receipt-unreachable") throw new Error("synthetic receipt outage");
      if (mode === "receipt-missing") return new Response(rpcBody(null));
      if (mode === "block-mismatch") return new Response(rpcBody({ ...RC, blockHash: "0x" + "a".repeat(64) }));
      return new Response(rpcBody(RC));
    }
    return new Response(rpcBody(null));
  });
}

async function answer(mode: Mode) {
  stub(mode);
  return (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
}

const cases: [Mode, string, boolean | null][] = [
  ["tx-unreachable", "RPC_QUORUM_UNREACHABLE", null],
  ["tx-disagreement", "RPC_QUORUM_DISAGREEMENT", null],
  ["tx-not-found", "TX_NOT_FOUND", false],
  ["receipt-unreachable", "RPC_QUORUM_UNREACHABLE", null],
  ["receipt-missing", "TX_RECEIPT_NOT_FOUND", null],
  ["block-mismatch", "TX_RECEIPT_BLOCK_MISMATCH", null],
];

describe("the 2-of-N quorum leg answers a limitation instead of a 5xx", () => {
  it.each(cases)("%s answers 200 with measured false and every graded field null", async (mode, code, found) => {
    const out = await answer(mode);
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe(code);
    expect(out.found).toBe(found);
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.signals).toEqual([]);
    expect(out.assessment_mode).toBe("hash_lookup");
    expect(out.chain).toBe("base");
    const a = String(out.answer);
    expect(a).toContain("was not assessed");
    expect(a).toContain("null, not low");
    expect(a).not.toContain("risk: found on");
    if (found === null) expect(a).not.toContain("did not confirm this transaction");
    if (found === false) expect(a).toContain("did not confirm this transaction");
    expect(out.verdict).not.toBe("low_risk");
    expect(out.verdict).not.toBe("verified");
  });

  it("the causes stay distinguishable: reason codes and sentences differ", async () => {
    // Sequential: the transport stub is a global, so concurrent modes would all see the last stub installed.
    const out: Record<string, any>[] = [];
    for (const [m] of cases) out.push(await answer(m));
    expect(new Set(out.map((o) => o.reason_code)).size).toBe(5);
    expect(new Set(out.map((o) => String(o.answer))).size).toBeGreaterThanOrEqual(5);
  });

  it("the limitation is receipted as evidence, and the receipt names the chain and the code", async () => {
    const out = await answer("tx-unreachable");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.reason_code).toBe("RPC_QUORUM_UNREACHABLE");
    expect(ev.chain).toBe("base");
    expect(ev.risk_level).toBeNull();
    expect(ev.found).toBeNull();
    expect(out.receipt_status).toBe("stored");
    expect(PROBE_CHAINS).toContain("base");
  });
});
