import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAIN_RPCS } from "../src/config/chains";
import { handleTx, txElapsedBucket } from "../src/handlers/txLookup";
// Brief 8 labels. Same injected-fetch harness as tests/tx-quorum-failure-label.test.ts: every failing or empty leg is a SYNTHETIC fetch behaviour (labelled); leg shapes follow the confirmed ethereum tx used by tests/tx.test.ts. Handler, quorum and logger are real.
// Every failing or empty leg here is an INJECTED fetch behaviour (labelled
// synthetic); the leg shapes (tx + receipt fields) follow the confirmed
// ethereum transaction used by tests/tx.test.ts. The handler, quorum and
// logger are real.
const TX = "0x1b9e2b48eb3510ee1a8aae2fc402139784f32d43b76d5853387cacb484a9a9d3";
const FROM = "0x5875db54cd9ae2b2a875e09bb731772297ae9d92";
const TO = "0x0000000aa232009084bd71a5797d089aa4edfad4";
const txObj = { hash: TX, from: FROM, to: TO, value: "0xde0b6b3a7640000", blockNumber: "0x193a989" };
const rcObj = { status: "0x1", blockNumber: "0x193a989", from: FROM, to: TO, transactionHash: TX };
type Mode = "ok" | "null" | "http429" | "http403" | "http503" | "timeout" | "garbage" | "transport" | "rpcerror";

// `rounds[0]` is the first poll of every leg, `rounds[1]` the re-poll (the last row repeats).
// A leg invocation starts with a batch request, so rounds are counted per URL on batch requests.
function install(rounds: Mode[] | Mode[][], chain = "ethereum"): void {
  const urls = CHAIN_RPCS[chain];
  const table: Mode[][] = Array.isArray(rounds[0]) ? (rounds as Mode[][]) : [rounds as Mode[]];
  const batches = new Map<string, number>();
  vi.stubGlobal("fetch", async (url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? "null"));
    const u = String(url);
    if (Array.isArray(body)) batches.set(u, (batches.get(u) ?? 0) + 1);
    const round = Math.max(0, (batches.get(u) ?? 1) - 1);
    const row = table[Math.min(round, table.length - 1)];
    const mode = row[urls.indexOf(u)] ?? "null";
    if (mode === "http429") return new Response("slow down", { status: 429 });
    if (mode === "http403") return new Response("no", { status: 403 });
    if (mode === "http503") return new Response("down", { status: 503 });
    if (mode === "timeout") throw new DOMException("The operation was aborted", "AbortError");
    if (mode === "transport") throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code: "ECONNRESET" }) });
    if (mode === "garbage") return new Response("<html>not json</html>", { status: 200 });
    const answer = (m: string): unknown => mode === "null" ? null : m === "eth_getTransactionByHash" ? txObj : rcObj;
    const one = (c: { id: number; method: string }) => mode === "rpcerror"
      ? { jsonrpc: "2.0", id: c.id, error: { code: -32000, message: "synthetic" } }
      : { jsonrpc: "2.0", id: c.id, result: answer(c.method) };
    const payload = Array.isArray(body) ? body.map(one) : one(body);
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
  });
}
const lines = (): Array<Record<string, unknown>> => vi.mocked(console.warn).mock.calls
  .map((c) => { try { return JSON.parse(String(c[0])); } catch { return undefined; } })
  .filter((l): l is Record<string, unknown> => l?.event === "tx_quorum_failed");
// The handler answers a quorum it cannot settle, so a call resolves with the answer body.
const call = (chain = "ethereum"): Promise<Record<string, unknown>> => handleTx({ tx_hash: TX, chain });

beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const only = (): Record<string, unknown> => { const f = lines(); expect(f).toHaveLength(1); return f[0]; };
describe("tx_quorum_failed brief 8 fields", () => {
  it("(a) 2 empty + 1 timeout: all_empty_with_errors, counts, retry_used, positions, same reason code", async () => {
    install(["null", "null", "timeout"]);
    const out = await call();
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
    expect(only()).toMatchObject({
      reason: "all_empty_with_errors", chain_class: "ethereum", answered_empty_count: 2, answered_nonempty_count: 0,
      errored_count: 1, retry_used: true, total_ms_bucket: "le_4000", leg_failure_by_position: ["ok_empty", "ok_empty", "timeout"],
    });
  }, 30000);
  it("(b) 0 answered: no_answer, zero answered counts, three errored, positions other_error", async () => {
    install(["http503", "garbage", "transport"]);
    const out = await call();
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
    expect(only()).toMatchObject({
      reason: "no_answer", answered_empty_count: 0, answered_nonempty_count: 0, errored_count: 3, retry_used: true,
      leg_failure_by_position: ["other_error", "other_error", "other_error"],
    });
  }, 30000);
  it("below_quorum: 1 non-empty answer, positions follow rpcs order", async () => {
    install(["timeout", "ok", "http429"]);
    const out = await call();
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
    expect(only()).toMatchObject({
      reason: "below_quorum", answered_empty_count: 0, answered_nonempty_count: 1, errored_count: 2, retry_used: true,
      leg_failure_by_position: ["timeout", "ok_nonempty", "other_error"],
    });
  }, 30000);
  it("position array length equals leg_count on a 2-RPC chain and chain_class is the closed chain", async () => {
    const chain = Object.keys(CHAIN_RPCS).find((c) => CHAIN_RPCS[c].length === 2 && c !== "ethereum");
    if (chain === undefined) return;
    install(["null", "timeout"], chain);
    await call(chain);
    const l = only();
    expect((l.leg_failure_by_position as unknown[]).length).toBe(l.leg_count);
    expect(l.chain_class).toBe(chain);
  }, 30000);
  it("(c) serialized line has no http, no 8+ hex run, and no chain name outside the closed list", async () => {
    install(["http429", "garbage", "timeout"]);
    await call();
    const raw = JSON.stringify(lines());
    expect(raw).not.toMatch(/https?:|[0-9a-f]{8}|blastapi|drpc|mevblocker|slow down|not json/i);
    const allowed = new Set(["ethereum", "base", "arbitrum", "optimism", "polygon", "sepolia", "base-sepolia", "other"]);
    expect(allowed.has(only().chain_class as string)).toBe(true);
    for (const url of CHAIN_RPCS.ethereum) expect(raw.includes(new URL(url).hostname)).toBe(false);
    expect(raw.includes(TX)).toBe(false);
  }, 30000);
  it("(d) success path and a clean 2-of-3 still log nothing, and the answer is unchanged", async () => {
    install(["ok", "ok", "ok"]);
    expect((await handleTx({ tx_hash: TX, chain: "ethereum" }) as Record<string, unknown>).status).toBe("confirmed");
    install(["ok", "ok", "http429"]);
    expect((await handleTx({ tx_hash: TX, chain: "ethereum" }) as Record<string, unknown>).status).toBe("confirmed");
    expect(lines()).toHaveLength(0);
  }, 30000);
  it("txElapsedBucket edges", () => {
    expect([0, 4000, 4001, 10000, 10001, 20000, 20001].map(txElapsedBucket)).toEqual(["le_4000", "le_4000", "le_10000", "le_10000", "le_20000", "le_20000", "gt_20000"]);
  });
  it("a throwing logger cannot change the answered limitation", async () => {
    vi.mocked(console.warn).mockImplementation(() => { throw new Error("x"); });
    install(["null", "null", "timeout"]);
    expect(await call()).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
  }, 30000);
});
