// TRANSACTION_RISK: one 4500 ms budget for the whole request, carried into the locator and both quorums.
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
const after = (ms: number, body: string) => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(body)), ms));

/** `probeDelay` is what every chain's locator call costs; `quorumDelay` is what the quorum legs cost. */
function stub(opts: { probeDelay: (chain: string) => number; quorumDelay: number }) {
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: string }) => {
    const u = String(url);
    if (u.includes("ofac.treas.gov")) return new Response(sdnWithout, { status: 200 });
    const method = JSON.parse(String(init?.body ?? "{}")).method as string;
    const chain = chainOf(u) ?? "";
    if (chain !== "base") return after(opts.probeDelay(chain), rpcBody(null));
    if (method === "eth_getTransactionByHash") {
      // The locator uses the first URL of the chain; the quorum uses all of them.
      if (u === CHAIN_RPCS.base[0]) return after(opts.probeDelay(chain), rpcBody(TX));
      return after(opts.quorumDelay, rpcBody(TX));
    }
    return after(opts.quorumDelay, rpcBody(RC));
  });
}

/** Our structured line only: the storage layer also logs plain text through console.log. */
const budgetLines = (logs: string[]) => logs.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).filter((l) => l.event === "transaction_risk_budget");

async function run(budgetMs = 20000) {
  const p = handleTransactionRisk({ transaction: HASH });
  await vi.advanceTimersByTimeAsync(budgetMs);
  return (await p) as Record<string, any>;
}

describe("the transaction-risk request budget", () => {
  it("a locator that cannot finish inside the budget answers the limitation at the budget", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });
    stub({ probeDelay: () => 1200, quorumDelay: 50 });
    const out = await run();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("REQUEST_BUDGET_EXCEEDED");
    expect(out.risk_level).toBeNull();
    expect(out.risk_score).toBeNull();
    expect(out.found).toBeNull();
    const a = String(out.answer);
    expect(a).toContain("was not assessed");
    expect(a).toContain("null, not low");
    expect(a).toContain("4500 ms request budget");
    // The stage is named, and the log line says the budget cut rather than the RPC failing.
    expect(a).toContain("five-chain locator");
    const cut = budgetLines(logs);
    expect(cut).toHaveLength(1);
    expect(cut[0]).toMatchObject({ budget_ms: 4500, cut: true, stage: "five-chain locator" });
    expect(cut[0].elapsed_ms).toBeGreaterThanOrEqual(4500);
  });

  it("a quorum that cannot answer inside what is left of the budget is cut, and says so", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });
    // Ethereum eats almost the whole budget; the hash is then located on base with ~600 ms left, and the quorum
    // legs are far slower than that.
    stub({ probeDelay: (chain) => (chain === "ethereum" ? 3900 : 5), quorumDelay: 5000 });
    const out = await run();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("REQUEST_BUDGET_EXCEEDED");
    expect(out.risk_level).toBeNull();
    expect(out.chain).toBe("base");
    expect(String(out.answer)).toContain("transaction quorum");
    const cut = budgetLines(logs);
    expect(cut[0]).toMatchObject({ cut: true, stage: "transaction quorum", chain: "base" });
  });

  it("a fast request is not cut, still grades, and logs its elapsed time", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });
    stub({ probeDelay: () => 5, quorumDelay: 5 });
    const out = await run();
    expect(out.risk_level).toBe("LOW");
    expect(out.risk_score).toBe(0);
    expect(out.reason_code).toBeUndefined();
    expect(out.measured).toBeUndefined();
    const line = budgetLines(logs).find((l) => l.stage === "clean");
    expect(line).toMatchObject({ budget_ms: 4500, cut: false, stage: "clean" });
    expect(line.elapsed_ms).toBeLessThan(4500);
  });
});
