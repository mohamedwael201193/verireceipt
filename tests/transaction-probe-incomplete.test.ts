// TRANSACTION_RISK: a probe that could not read a chain is unknown, not absence and not a refusal.
// Before this change a single unreadable leg turned a genuine not-found into a 502, which the node counts
// as no usable answer for the epoch. It now answers 200 with nulls and the limitation named. A clean all-null
// scan no longer serves the old LOW floor: it is TX_NOT_FOUND with both graded fields null (rewritten 2026-12-07).
// Offline only: every body is a synthetic fixture body, the transport is a stub, no live call is made.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/tx-probe-incomplete-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleTransactionRisk, PROBE_CHAINS } from "../src/handlers/transactionRisk";
import { answerDiagnostics } from "../src/core/answerClass";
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

type Plan = { holds: string[]; errorOn?: string[] };
function stub(plan: Plan) {
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
    // The Bitcoin leg is asked only after a clean all-null EVM scan; both mirrors answer 404 here, a definite absence.
    if (u.includes("blockstream.info") || u.includes("mempool.space")) return new Response("Transaction not found", { status: 404 });
    const method = JSON.parse(String(init?.body ?? "{}")).method as string;
    const chain = chainOf(u) ?? "";
    if (plan.errorOn?.includes(chain)) throw new Error("synthetic probe outage");
    if (method === "eth_getTransactionByHash") return new Response(rpcBody(plan.holds.includes(chain) ? TX : null));
    if (method === "eth_getTransactionReceipt") return new Response(rpcBody(plan.holds.includes(chain) ? RC : null));
    return new Response(rpcBody(null));
  });
}

// 2026-12-16: PROBE_CHAINS grew from five mainnet chains to seven, adding sepolia and base-sepolia at the END of the
// order so no mainnet ask pays a new leg. Every count and scope string below moved with it: '1 of 5' is now '1 of 7',
// the locator stage is '7-chain locator', and the full scope names the two testnets. The old promise - five chains and
// nothing else - is what these assertions used to hold.
describe("a chain probe that could not read a chain", () => {
  it("answers 200 with nulls and a named limitation instead of refusing with a 502", async () => {
    stub({ holds: [], errorOn: ["optimism"] });
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.found).toBeNull();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("RPC_PROBE_INCOMPLETE");
    expect(out.probe_errors).toBe(1);
    expect(out.probe_chains_failed).toEqual(["optimism"]);
    expect(out.assessment_mode).toBe("hash_lookup");
    expect(out.signals).toEqual([]);
    const answer = String(out.answer);
    expect(answer).toContain("did not return a readable answer on 1 of 7 chains (optimism)");
    expect(answer).toContain("absence from the probed chains is not established");
    expect(answer).toContain("null, not low");
    expect(answer).not.toContain("RPC_QUORUM_UNREACHABLE");
    // The remaining four legs answered cleanly, and the answer says which they were.
    expect(answer).toContain("ethereum, base, arbitrum, polygon");
    const ev = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
    expect(ev.found).toBeNull();
    expect(ev.probe_failed_chains).toEqual(["optimism"]);
    expect(ev.probe_bodies.ethereum).toContain('"result":null');
    expect(answerDiagnostics("TRANSACTION_RISK_GENERAL", out).answerClass).toMatchObject({ mode: "hash_lookup", risk_level_out: null, probe_errors_bucket: "1+" });
  });

  it("names the legs that failed rather than a constant", async () => {
    stub({ holds: [], errorOn: ["optimism"] });
    const one = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    stub({ holds: [], errorOn: ["optimism", "polygon", "arbitrum"] });
    const three = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    expect(String(one.answer)).not.toBe(String(three.answer));
    expect(String(three.answer)).toContain("did not return a readable answer on 3 of 7 chains (arbitrum, optimism, polygon)");
    expect(String(three.answer)).toContain("ethereum, base");
    expect(three.probe_errors).toBe(3);
    expect(one.probe_chains_failed).toEqual(["optimism"]);
    expect(String(one.answer)).toContain("1 of 7 chains (optimism)");
    expect(String(one.answer)).not.toContain("3 of 5");
  });

  it("a clean all-null scan is TX_NOT_FOUND with no grade, not the LOW floor", async () => {
    // Rewritten 2026-12-07 with the same policy change as transaction-risk.test.ts and
    // transaction-risk-multichain.test.ts: a hash no chain returned was graded LOW 0.2, which is a verdict on a
    // transaction that was never located. The third file pinning the old floor was missed on the first pass.
    stub({ holds: [] });
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.found).toBe(false);
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("TX_NOT_FOUND");
    expect(out.verdict).toBe("unverified");
    expect(String(out.summary)).toContain("every probe answered cleanly");
    expect(String(out.summary)).toContain("no risk level and no risk score are issued");
  });

  // Captured from the build at cum/t15, re-captured 2026-12-07 with the A1 answer rewrite.
  it("a found hash answers byte for byte what the captured clean-path answer says", async () => {
    stub({ holds: ["base"] });
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    const base = readFileSync(join(__dirname, "fixtures/transaction-risk/found-hash-answer-at-cum-t15.txt"), "utf8");
    // The graded sentence carries the time it was graded; the pin holds that value masked and everything else exact.
    const mask = (v: string) => v.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "<ts>");
    expect(mask(String(out.answer))).toBe(base);
    expect(out.risk_level).toBe("LOW");
    expect(out.found).toBeUndefined();
  });

  it("a timeout, an error envelope and a body for another transaction are one class, and the sentence names none of them", async () => {
    const kind = async (which: "transport" | "envelope" | "other") => {
      vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
        const u = String(url);
        if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
    // The Bitcoin leg is asked only after a clean all-null EVM scan; both mirrors answer 404 here, a definite absence.
    if (u.includes("blockstream.info") || u.includes("mempool.space")) return new Response("Transaction not found", { status: 404 });
        const method = JSON.parse(String(init?.body ?? "{}")).method as string;
        const chain = chainOf(u) ?? "";
        if (chain === "base" && method === "eth_getTransactionByHash") {
          if (which === "transport") throw new Error("synthetic probe outage");
          if (which === "envelope") return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32029, message: "synthetic rate limit" } }));
          return new Response(rpcBody({ ...TX, hash: "0x" + "5d".repeat(32) }));
        }
        return new Response(rpcBody(null));
      });
      const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
      vi.unstubAllGlobals();
      return out;
    };
    const a = await kind("transport"), b = await kind("envelope"), c = await kind("other");
    for (const out of [a, b, c]) {
      expect(out.reason_code).toBe("RPC_PROBE_INCOMPLETE");
      expect(out.probe_chains_failed).toEqual(["base"]);
      // One wording that is true of all three, and a claim about none of them.
      expect(String(out.answer)).toContain("did not return a readable answer on 1 of 7 chains (base)");
      expect(String(out.answer)).not.toContain("timeout");
      expect(String(out.answer)).not.toContain("rate limit");
      expect(String(out.answer)).not.toContain("another transaction");
    }
    expect(String(b.answer)).toBe(String(a.answer));
    expect(String(c.answer)).toBe(String(a.answer));
  });

  it("one unreadable leg cannot turn a located hash into a limitation answer", async () => {
    // The hash is on base; ethereum being unreadable is irrelevant to grading it on base's own quorum.
    stub({ holds: ["base"], errorOn: ["ethereum"] });
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    expect(out.risk_level).toBe("LOW");
    expect(String(out.answer)).toContain("on base");
    expect(String(out.answer)).not.toContain("was not assessed");
    expect(PROBE_CHAINS).toContain("optimism");
  });
});
