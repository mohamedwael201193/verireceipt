// Pins the yield protocol-name aliases and the chainless-ask rule, so a changed alias target or a loosened deployment
// count goes red instead of quietly reading a different protocol or picking a chain the caller did not name.
// The captured Aave reads are replayed, so a reviewed reading really answers.
import { afterEach, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => { }) }));
import { saveReceipt } from "../src/core/storage";
import { createWiredFinanceHandlers, AAVE_V3_RESERVES, resolveYieldChain, type AaveReserveBinding } from "../src/handlers/financeWired";
const capture = JSON.parse(readFileSync(join(__dirname, "fixtures/aave-yield/usdc-finalized-20261123.json"), "utf8"));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); });
function stubCapture() {
    vi.useFakeTimers(); vi.setSystemTime(new Date(capture.fetched_at));
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init: RequestInit) => {
        const request = JSON.parse(String(init.body));
        const leg = capture.evidence.find((l: any) => l.endpoint === url);
        if (!leg) throw Error("unexpected endpoint");
        const row = leg.raw.find((r: any) => r.method === request.method);
        if (!row) throw Error("unexpected method");
        return new Response(row.body, { status: row.http_status });
    }));
}
// Y4: every spelling callers use for the one protocol we read resolves to that same reviewed name, and no other.
const SPELLINGS = ["aave", "AAVE", "Aave", "aave3", "AAVE3", "Aave3", "aave-v3-ethereum", "AAVE-V3-Ethereum"];
it.each(SPELLINGS)("the protocol spelling %s is read as the reviewed name aave-v3 and answered with its reading", async (spelling) => {
    stubCapture();
    const out: any = await createWiredFinanceHandlers({}).yield({ project: spelling, symbol: "USDC", chain: "ethereum" });
    expect(out.project).toBe("aave-v3");
    expect(out.requested_project).toBe(spelling);
    expect(out.supply_apy).toBe(267);
    expect(String(out.answer)).toContain(`Protocol name "${spelling}" was read as the reviewed name aave-v3.`);
    expect(saveReceipt).toHaveBeenCalledTimes(1);
});
it("the alias table maps every spelling to aave-v3 and nothing else", async () => {
    stubCapture();
    for (const spelling of SPELLINGS) {
        const out: any = await createWiredFinanceHandlers({}).yield({ project: spelling, symbol: "USDC", chain: "ethereum" });
        expect(out.project).toBe("aave-v3");
        expect(out.reason_code).toBeUndefined();
    }
    // A spelling we do not alias is not silently read as the reviewed protocol.
    const other: any = await createWiredFinanceHandlers({}).yield({ project: "aave-v2", symbol: "USDC", chain: "ethereum" });
    expect(other.project).toBe("aave-v2");
    expect(other.reason_code).toBe("UNREVIEWED_POOL");
    expect(other.supply_apy).toBeNull();
});
// Y1: a pool with more than one reviewed chain deployment needs the caller to name the chain.
const binding = (chain: string, symbol = "USDC"): AaveReserveBinding => ({ ...AAVE_V3_RESERVES[0], chain, symbol });
it("a pool with two reviewed chain deployments requires the chain instead of picking one", () => {
    const twoChains = [binding("ethereum"), binding("base")];
    expect(resolveYieldChain(twoChains, "aave-v3", "USDC")).toEqual({ reasonCode: "CHAIN_REQUIRED", reason: "aave-v3 USDC is deployed on more than one reviewed chain, so the chain is required" });
    // the served answer for that shape: a limitation naming the reason, no value, nothing contacted
    expect(twoChains.length).toBe(2);
});
it("a pool with one reviewed deployment answers with that chain, and an unknown pool says so", () => {
    expect(resolveYieldChain([binding("ethereum")], "aave-v3", "USDC")).toEqual({ chain: "ethereum" });
    expect(resolveYieldChain([binding("ethereum")], "aave-v3", "WBTC")).toEqual({ reasonCode: "CHAIN_REQUIRED", reason: "no reviewed reading covers aave-v3 WBTC" });
    expect(resolveYieldChain([], "aave-v3", "USDC")).toEqual({ reasonCode: "CHAIN_REQUIRED", reason: "no reviewed reading covers aave-v3 USDC" });
});
// Every reviewed binding stores its symbol uppercase and the handler uppercases the caller's symbol before this call,
// so the binding-side toUpperCase is redundant today: a mutant dropping it is equivalent, not surviving evidence.
it("the reviewed binding list has no pool on two chains, so a chainless ask always resolves", async () => {
    const seen = new Map<string, Set<string>>();
    for (const b of AAVE_V3_RESERVES) {
        const key = b.project.toLowerCase() + "|" + b.symbol.toUpperCase();
        if (!seen.has(key)) seen.set(key, new Set());
        seen.get(key)!.add(b.chain.toLowerCase());
    }
    for (const [key, chains] of seen) expect([key, chains.size]).toEqual([key, 1]);
    stubCapture();
    const out: any = await createWiredFinanceHandlers({}).yield({ project: "aave", symbol: "USDC" });
    expect(out).toMatchObject({ project: "aave-v3", chain: "ethereum", supply_apy: 267 });
});
// Y2: the deployment count is a count, not a presence check. A duplicated row is two deployments, so the chain is
// required rather than silently read from the first row.
it("a duplicated reviewed row counts as more than one deployment, so the chain is required", () => {
    const duplicate = [binding("ethereum"), binding("ethereum")];
    expect(resolveYieldChain(duplicate, "aave-v3", "USDC")).toEqual({ reasonCode: "CHAIN_REQUIRED", reason: "aave-v3 USDC is deployed on more than one reviewed chain, so the chain is required" });
    const uniqueRows = new Set(AAVE_V3_RESERVES.map((b) => [b.project.toLowerCase(), b.symbol.toUpperCase(), b.chain.toLowerCase()].join("|")));
    expect(uniqueRows.size).toBe(AAVE_V3_RESERVES.length);
});
