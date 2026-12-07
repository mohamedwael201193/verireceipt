// TRANSACTION_RISK, located-hash branch: a receipt that cannot be stored is a disclosure, not a 502.
// At a4dd584 gradeHashOnChain turned a saveReceipt failure into upstreamUnavailable RECEIPT_PERSIST_FAILED, so a
// storage fault threw away a measurement the quorum had already made - a non-2xx that scores nothing at the node.
// The file's own not-found and incomplete-probe paths already degrade to receipt_status "persist_failed"; this does
// the same on the graded path, and the graded answer must be otherwise untouched.
// Offline only: synthetic fixture bodies, stubbed transport, storage mocked to fail on demand.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/tx-persist-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

// The build's own clean-path answer, captured at a4dd584 and re-captured 2026-12-07 with the A1 answer rewrite (the
// graded sentence changed; no other field of the body did) and again the same day for review round five's K3, which
// added sanctions_screened and sanctions_match to this answer so the four screening sites state the same two fields.
// Stored here with only the run-volatile values (ISO timestamps, receipt ids, the digest that hashes them) replaced by
// placeholders.
const captured = JSON.parse(readFileSync(join(__dirname, "fixtures/transaction-risk/located-clean-path-a4dd584.json"), "utf8"));
const state = vi.hoisted(() => ({ persistFails: false }));
vi.mock("../src/core/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/storage")>();
  return {
    ...actual,
    saveReceipt: async (...args: Parameters<typeof actual.saveReceipt>) => {
      if (state.persistFails) throw new Error("synthetic persist failure");
      return actual.saveReceipt(...args);
    },
  };
});
import { handleTransactionRisk } from "../src/handlers/transactionRisk";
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

/** The clean path: the probe locates the hash on base and every quorum leg answers with the same tx and receipt. */
function stubClean() {
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
    const method = JSON.parse(String(init?.body ?? "{}")).method as string;
    if ((chainOf(u) ?? "") !== "base") return new Response(rpcBody(null));
    if (method === "eth_getTransactionByHash") return new Response(rpcBody(TX));
    if (method === "eth_getTransactionReceipt") return new Response(rpcBody(RC));
    return new Response(rpcBody(null));
  });
}

/** The probe locates the hash on base and then every quorum leg on that chain is unreachable. */
function stubQuorumOutage() {
  const seen: Record<string, number> = {};
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
    const method = JSON.parse(String(init?.body ?? "{}")).method as string;
    const chain = chainOf(u) ?? "";
    if (chain !== "base") return new Response(rpcBody(null));
    seen[chain] = (seen[chain] ?? 0) + 1;
    if (seen[chain] === 1 && method === "eth_getTransactionByHash") return new Response(rpcBody(TX));
    throw new Error("synthetic quorum outage");
  });
}

function sortKeys(v: any): any {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}
/** Canonical text of an answer, with only the run-volatile values masked: timestamps, receipt ids, their digest. */
function normalize(v: unknown): string {
  return JSON.stringify(sortKeys(v))
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "<ts>")
    .replace(/rcpt_[0-9A-Z]{26}/g, "<receipt_id>")
    .replace(/"[0-9a-f]{64}"/g, '"<sha256>"');
}

describe("the located-hash branch: storage failure and the untouched clean path", () => {
  it("the clean path is byte-identical to the captured clean-path answer", async () => {
    state.persistFails = false;
    stubClean();
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    expect(normalize(out)).toBe(normalize(captured));
    expect(out.risk_level).toBe("LOW");
    expect(out.risk_score).toBe(0);
    expect(out.receipt_status).toBeUndefined();
    expect(out.reason_code).toBeUndefined();
    expect(out.measured).toBeUndefined();
  });

  it("a receipt that cannot be stored still serves the measurement it already made", async () => {
    state.persistFails = true;
    stubClean();
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    // 200 with a real grade, not the limitation shape: the quorum read succeeded, only the save did not.
    expect(out.risk_level).toBe("LOW");
    expect(out.risk_score).toBe(0);
    expect(out.signals).toEqual([]);
    expect(out.verdict).toBe("verified");
    // The graded sentence now carries the time it was graded, so the two sides are compared with that one
    // run-volatile value masked - everything else in the answer is compared exactly.
    expect(normalize(out.answer)).toBe(normalize(captured.answer));
    expect(normalize(out.summary)).toBe(normalize(captured.summary));
    // The storage fault is disclosed, in the field the file's other degraded paths already use.
    expect(out.receipt_status).toBe("persist_failed");
    // A receipt that was never written must not be quoted: no id and no audit link that would resolve to nothing.
    expect((out.receipt as Record<string, unknown>).receipt_id).toBeUndefined();
    expect((out.receipt as Record<string, unknown>).audit_url).toBeUndefined();
    expect(JSON.stringify(out)).not.toMatch(/rcpt_[A-Z0-9]{26}/);
    expect(String(out.source)).toContain("could not be persisted");
    expect(out.confidence).toBe(0.85);
    // And it is not dressed up as a limitation or a refusal.
    expect(out.measured).toBeUndefined();
    expect(out.reason_code).toBeUndefined();
    expect(String(out.answer)).not.toContain("was not assessed");
  });

  it("a limitation answer whose own receipt could not be stored quotes no id and no audit link", async () => {
    state.persistFails = true;
    stubQuorumOutage();
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("RPC_QUORUM_UNREACHABLE");
    expect(out.risk_level).toBeNull();
    expect(out.receipt_status).toBe("persist_failed");
    expect((out.receipt as Record<string, unknown>).receipt_id).toBeUndefined();
    expect((out.receipt as Record<string, unknown>).audit_url).toBeUndefined();
    expect(JSON.stringify(out)).not.toMatch(/rcpt_[A-Z0-9]{26}/);
  });

  it("the same limitation answer keeps its stored receipt id when the save succeeds", async () => {
    state.persistFails = false;
    stubQuorumOutage();
    const out = (await handleTransactionRisk({ transaction: HASH })) as Record<string, any>;
    expect(out.reason_code).toBe("RPC_QUORUM_UNREACHABLE");
    expect(out.receipt_status).toBe("stored");
    expect(String((out.receipt as Record<string, unknown>).receipt_id)).toMatch(/^rcpt_[A-Z0-9]{26}$/);
    expect(String((out.receipt as Record<string, unknown>).audit_url)).toContain(String((out.receipt as Record<string, unknown>).receipt_id));
  });
});
