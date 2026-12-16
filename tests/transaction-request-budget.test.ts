// TRANSACTION_RISK: one 8000 ms budget for the whole request, carried into the locator and both quorums.
// Before this the only ceilings were per leg - 4000 ms per chain probe, 4200 ms per quorum read plus a 1100 ms
// recovery sleep - so a slow chain or a slow quorum could hold the request far past anything the node would wait
// for, and the request that runs long is the one that counts as no answer at all. Now the budget is checked before
// each chain and clamped into every read, and a request that runs out answers the limitation at the budget instead.
// Offline only: synthetic fixture bodies, stubbed transport, fake timers so the budget is exercised without waiting.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/tx-budget-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });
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
/** Resolves with the body after `ms`, and rejects on abort the way a real fetch does: the per-read clamps are
 * enforced by aborting the request, so a stub that ignored the signal would let every clamp pass untested. */
const after = (ms: number, body: string, signal?: AbortSignal | null) => new Promise<Response>((resolve, reject) => {
  const timer = setTimeout(() => resolve(new Response(body)), ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted by the caller's timeout")); });
});

/** `probeDelay` is what every chain's locator call costs; the two quorum legs have their own costs, so a test can
 * spend the budget in one leg and prove which clamp cut the request. */
function stub(opts: { probeDelay: (chain: string) => number; txDelay: number; receiptDelay: number; hitChain?: string; sdn?: "ok" | "fail" | "hang" }) {
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string; signal?: AbortSignal | null }) => {
    const u = String(url);
    if (u.includes("ofac.treas.gov")) {
      if (opts.sdn === "fail") return new Response("upstream error", { status: 503 });
      if (opts.sdn === "hang") return new Promise<Response>(() => {});
      return new Response(sdnWithout, { status: 200 });
    }
    const method = JSON.parse(String(init?.body ?? "{}")).method as string;
    const chain = chainOf(u) ?? "";
    const hit = opts.hitChain ?? "base";
    if (chain !== hit) return after(opts.probeDelay(chain), rpcBody(null), init?.signal);
    if (method === "eth_getTransactionByHash") {
      // The locator uses the first URL of the chain; the quorum uses all of them.
      if (u === CHAIN_RPCS[hit][0]) return after(opts.probeDelay(chain), rpcBody(TX), init?.signal);
      return after(opts.txDelay, rpcBody(TX), init?.signal);
    }
    return after(opts.receiptDelay, rpcBody(RC), init?.signal);
  });
}

/** Our structured line only: the storage layer also logs plain text through console.log. */
const budgetLines = (logs: string[]) => logs.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).filter((l) => l.event === "transaction_risk_budget");

async function run(budgetMs = 20000) {
  const p = handleTransactionRisk({ transaction: HASH });
  await vi.advanceTimersByTimeAsync(budgetMs);
  return (await p) as Record<string, any>;
}

// 2026-12-16: PROBE_CHAINS grew from five mainnet chains to seven, adding sepolia and base-sepolia at the END of the
// order so no mainnet ask pays a new leg. Every count and scope string below moved with it: '1 of 5' is now '1 of 7',
// the locator stage is '7-chain locator', and the full scope names the two testnets. The old promise - five chains and
// nothing else - is what these assertions used to hold.
describe("the transaction-risk request budget", () => {
  it("a locator that cannot finish inside the budget answers the limitation at the budget", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });
    stub({ probeDelay: () => 2100, txDelay: 5, receiptDelay: 5 });
    const out = await run();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("REQUEST_BUDGET_EXCEEDED");
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.found).toBeNull();
    const a = String(out.answer);
    expect(a).toContain("was not assessed");
    expect(a).toContain("null, not low");
    expect(a).toContain("8000 ms request budget");
    // The stage is named, and the log line says the budget cut rather than the RPC failing.
    expect(a).toContain("7-chain locator");
    const cut = budgetLines(logs);
    expect(cut).toHaveLength(1);
    expect(cut[0]).toMatchObject({ budget_ms: 8000, cut: true, stage: "7-chain locator" });
    expect(cut[0].elapsed_ms).toBeGreaterThanOrEqual(8000);
  });

  it("a quorum that cannot answer inside what is left of the budget is cut, and says so", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });
    // Two chains eat almost the whole budget; the hash is located on base with ~200 ms left, and the quorum legs
    // are far slower than that.
    stub({ probeDelay: (chain) => (chain === "ethereum" || chain === "base" ? 3900 : 5), txDelay: 5000, receiptDelay: 5000 });
    const out = await run();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("REQUEST_BUDGET_EXCEEDED");
    expect(out.risk_level).toBeNull();
    expect(out.chain).toBe("base");
    expect(String(out.answer)).toContain("transaction quorum");
    const cut = budgetLines(logs);
    expect(cut[0]).toMatchObject({ cut: true, stage: "transaction quorum", chain: "base" });
  });

  it("an OFAC fetch that fails answers the limitation instead of a 502", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    stub({ probeDelay: () => 5, txDelay: 5, receiptDelay: 5, sdn: "fail" });
    const out = await run();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("SANCTIONS_UNAVAILABLE");
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.found).toBeNull();
    const a = String(out.answer);
    expect(a).toContain("was not assessed");
    expect(a).toContain("null, not low");
    expect(a).toContain("OFAC SDN list could not be read");
    expect(a).not.toContain("risk: found on");
  });

  it("an OFAC fetch that runs past the budget is cut, and the stage is sanctions screening", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });
    stub({ probeDelay: () => 5, txDelay: 5, receiptDelay: 5, sdn: "hang" });
    const out = await run();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("REQUEST_BUDGET_EXCEEDED");
    expect(out.risk_level).toBeNull();
    expect(String(out.answer)).toContain("sanctions screening");
    expect(budgetLines(logs)[0]).toMatchObject({ cut: true, stage: "sanctions screening" });
  });

  it("a cut before a chain is settled claims no chain and no quorum in the served receipt", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    stub({ probeDelay: () => 2100, txDelay: 5, receiptDelay: 5, hitChain: "none" });
    const out = await run();
    expect(out.reason_code).toBe("REQUEST_BUDGET_EXCEEDED");
    expect(out.chain).toBeNull();
    const receipt = out.receipt as Record<string, unknown>;
    expect(receipt.upstream_url).toBe("local:transaction-risk-budget");
    expect(String(receipt.quorum_votes)).toContain("No grade was produced");
    // Nothing was located, so nothing may say it was.
    const served = JSON.stringify(out);
    expect(served).not.toContain("Located on null");
    expect(served).not.toContain("quorum null");
    expect(served).not.toContain("located on this chain");
  });

  it("a scan cut after it located the hash names the chain it found and claims no quorum", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    stub({ probeDelay: () => 2100, txDelay: 5, receiptDelay: 5 });
    const out = await run();
    expect(out.reason_code).toBe("REQUEST_BUDGET_EXCEEDED");
    // The scan did establish the chain before it ran out; saying otherwise would be a definite value where the code
    // does know the answer, which is the defect this whole unit is about, pointing the other way.
    expect(out.chain).toBe("base");
    expect(String(out.answer)).toContain("already been located on base");
    expect(out.risk_level).toBeNull();
    expect(out.measured).toBe(false);
    const receipt = out.receipt as Record<string, unknown>;
    expect(receipt.upstream_url).toBe("local:transaction-risk-quorum base");
    // Still no quorum and no grade claimed anywhere.
    expect(JSON.stringify(out)).not.toContain("Located on null");
    expect(JSON.stringify(out)).not.toContain("risk: found on");
  });

  it("the locator clamp is what stops the scan, not the pre-chain check alone", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });
    // Every chain costs 3900 ms, so after two the scan has 200 ms left. The third chain would spend its full 3900 and
    // must be clamped to what is left, which ends the scan at the budget. Without the clamp it runs to 11700 ms, which
    // is exactly the overshoot the clamp exists to prevent.
    stub({ probeDelay: () => 3900, txDelay: 5, receiptDelay: 5, hitChain: "arbitrum" });
    const out = await run();
    expect(out.reason_code).toBe("REQUEST_BUDGET_EXCEEDED");
    expect(String(out.answer)).toContain("7-chain locator");
    expect(budgetLines(logs)[0].elapsed_ms).toBeLessThanOrEqual(8200);
  });

  it("the transaction-quorum clamp is what cuts the leg, not the receipt leg after it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });
    // Two chains cost 3900 ms each, so the scan leaves ~200 ms. A 1000 ms transaction leg must be clamped to what is
    // left and cut there; without the clamp it would answer at 1000 ms and the cut would land on the receipt leg.
    stub({ probeDelay: (chain) => (chain === "ethereum" || chain === "base" ? 3900 : 5), txDelay: 1000, receiptDelay: 1000 });
    const out = await run();
    expect(out.reason_code).toBe("REQUEST_BUDGET_EXCEEDED");
    expect(String(out.answer)).toContain("transaction quorum");
    expect(budgetLines(logs)[0].stage).toBe("transaction quorum");
  });

  it("the receipt-quorum clamp is what cuts the request, not the leg completing late", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    // The locator leaves ~200 ms, the transaction quorum is instant, and the receipt legs would take 1000 ms each.
    // Clamped, the request is cut at the budget; unclamped, the measurement completes 400 ms past it and is graded.
    stub({ probeDelay: (chain) => (chain === "ethereum" || chain === "base" ? 3900 : 5), txDelay: 5, receiptDelay: 1000 });
    const out = await run();
    expect(out.reason_code).toBe("REQUEST_BUDGET_EXCEEDED");
    expect(String(out.answer)).toContain("receipt quorum");
    expect(out.risk_level).toBeNull();
  });

  it("a fast request is not cut, still grades, and logs its elapsed time", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });
    stub({ probeDelay: () => 5, txDelay: 5, receiptDelay: 5 });
    const out = await run();
    expect(out.risk_level).toBe("LOW");
    expect(out.risk_score).toBe(0);
    expect(out.reason_code).toBeUndefined();
    expect(out.measured).toBeUndefined();
    const line = budgetLines(logs).find((l) => l.stage === "clean");
    expect(line).toMatchObject({ budget_ms: 8000, cut: false, stage: "clean" });
    expect(line.elapsed_ms).toBeLessThan(8000);
  });
});
