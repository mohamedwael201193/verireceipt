import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAIN_RPCS } from "../src/config/chains";
import { handleTx, classifyTxLegFailure } from "../src/handlers/txLookup";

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

describe("tx_quorum_failed label", () => {
  it("all 3 legs 429: no_answer, three http_429, answered as QUORUM_UNREACHABLE", async () => {
    install(["http429", "http429", "http429"]);
    const out = await call();
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
    const found = lines();
    expect(found).toHaveLength(1);
    expect(found[0]).toEqual({
      event: "tx_quorum_failed", reason: "no_answer", leg_count: 3, answered_count: 0,
      leg_classes: { http_429: 3 }, elapsed_ms_bucket: expect.stringMatching(/^le_(1000|4000)$/),
      chain_class: "ethereum", answered_empty_count: 0, answered_nonempty_count: 0, errored_count: 3, retry_used: true,
      total_ms_bucket: "le_4000", leg_failure_by_position: ["other_error", "other_error", "other_error"],
    });
  }, 30000);
  it("2 empty legs plus 1 timeout: all_empty_with_errors with one timeout", async () => {
    install(["null", "null", "timeout"]);
    const out = await call();
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
    const found = lines();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ reason: "all_empty_with_errors", leg_count: 3, answered_count: 2, leg_classes: { timeout: 1 } });
  }, 30000);
  it("1 garbage leg plus 2 empty legs: garbage counted", async () => {
    install(["garbage", "null", "null"]);
    const out = await call();
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
    expect(lines()[0]).toMatchObject({ reason: "all_empty_with_errors", answered_count: 2, leg_classes: { garbage: 1 } });
  }, 30000);
  it("only one leg answers (below quorum): below_quorum with the other classes", async () => {
    install(["ok", "http403", "http503"]);
    const out = await call();
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
    expect(lines()[0]).toMatchObject({ reason: "below_quorum", leg_count: 3, answered_count: 1, leg_classes: { http_403: 1, http_5xx: 1 } });
  }, 30000);
  it("transport and JSON-RPC error legs are labelled apart", async () => {
    install(["transport", "rpcerror", "http429"]);
    await call();
    expect(lines()[0]).toMatchObject({ reason: "no_answer", leg_classes: { http_429: 1, transport: 1, other: 1 } });
  }, 30000);
  it("re-polled leg recovers empty, another stays errored: all_empty_with_errors from the first path", async () => {
    // round 0: one empty leg, two errored; re-poll: the second leg recovers empty, the third still fails
    install([["null", "http429", "http403"], ["null", "null", "http403"]]);
    const out = await call();
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatchObject({ reason: "all_empty_with_errors", answered_count: 2, leg_classes: { http_403: 1 } });
  }, 30000);
  it("a leg that errors in round 0 but recovers on re-poll is not counted", async () => {
    install([["http429", "http429", "http429"], ["http429", "null", "null"]]);
    await call();
    expect(lines()[0]).toMatchObject({ reason: "all_empty_with_errors", leg_classes: { http_429: 1 } });
  }, 30000);
  it("an empty leg that errors on re-poll is labelled with its re-poll failure", async () => {
    install([["null", "null", "http429"], ["null", "http403", "http429"]]);
    const out = await call();
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
    expect(lines()[0]).toMatchObject({ reason: "all_empty_with_errors", answered_count: 1, leg_classes: { http_403: 1, http_429: 1 } });
  }, 30000);
  it("empty legs that all fail the re-poll: pickQuorum no_answer is logged (zero answered)", async () => {
    install([["null", "null", "http429"], ["http403", "http503", "http429"]]);
    const out = await call();
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
    expect(out.quorum_votes).toBe("no source answered");
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatchObject({ reason: "no_answer", leg_count: 3, answered_count: 0, leg_classes: { http_403: 1, http_5xx: 1, http_429: 1 } });
  }, 30000);
  it("leg_count follows the chain (a 2-leg chain)", async () => {
    install(["http429", "http429"], "polygon");
    const out = await call("polygon");
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
    expect(lines()[0]).toMatchObject({ reason: "no_answer", leg_count: 2, answered_count: 0, leg_classes: { http_429: 2 } });
  }, 30000);
  it("a leg error whose message getter throws still produces a line and the same limitation", async () => {
    vi.stubGlobal("fetch", async () => {
      throw Object.create(Error.prototype, { message: { get() { throw new Error("hostile"); } }, name: { get() { throw new Error("hostile"); } } });
    });
    const out = await call();
    expect(out).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
    expect(lines()[0]).toMatchObject({ reason: "no_answer", leg_classes: { other: 3 } });
  }, 30000);
  it("the line carries no url, host, hash, chain or text", async () => {
    install(["http429", "garbage", "timeout"]);
    await call();
    const raw = JSON.stringify(lines());
    expect(raw).not.toMatch(/blastapi|drpc|mevblocker|https?:|0x[0-9a-f]{8}|slow down|not json/i);
    expect(Object.keys(lines()[0]).sort()).toEqual(["answered_count", "answered_empty_count", "answered_nonempty_count", "chain_class", "elapsed_ms_bucket", "errored_count", "event", "leg_classes", "leg_count", "leg_failure_by_position", "reason", "retry_used", "total_ms_bucket"]);
  }, 30000);
  it("success path (3 agreeing legs) logs nothing and answers", async () => {
    install(["ok", "ok", "ok"]);
    const out = await handleTx({ tx_hash: TX, chain: "ethereum" }) as Record<string, unknown>;
    expect(out.status).toBe("confirmed");
    expect(lines()).toHaveLength(0);
  });
  it("a 2-of-3 quorum with one failed leg logs nothing", async () => {
    install(["ok", "ok", "http429"]);
    const out = await handleTx({ tx_hash: TX, chain: "ethereum" }) as Record<string, unknown>;
    expect(out.status).toBe("confirmed");
    expect(lines()).toHaveLength(0);
  }, 30000);
  it("unanimous empty with no errors is still a not_found answer and logs nothing", async () => {
    install(["null", "null", "null"]);
    const out = await handleTx({ tx_hash: TX, chain: "ethereum" }) as Record<string, unknown>;
    expect(out.status).toBe("not_found");
    expect(lines()).toHaveLength(0);
  }, 30000);
  it("a throwing logger cannot change the answered limitation", async () => {
    vi.mocked(console.warn).mockImplementation(() => { throw new Error("sink down"); });
    install(["http429", "http429", "http429"]);
    expect(await call()).toMatchObject({ reason_code: "QUORUM_UNREACHABLE", measured: false, status: null, verdict: "unverified" });
  }, 30000);
  it("classifier edges (injected error objects, labelled)", () => {
    expect(classifyTxLegFailure(new Error("RPC HTTP 429 from http://h"))).toBe("http_429");
    expect(classifyTxLegFailure(new Error("RPC HTTP 403 from http://h"))).toBe("http_403");
    expect(classifyTxLegFailure(new Error("RPC HTTP 500 from http://h"))).toBe("http_5xx");
    expect(classifyTxLegFailure(new Error("RPC HTTP 599 from http://h"))).toBe("http_5xx");
    expect(classifyTxLegFailure(new Error("RPC HTTP 404 from http://h"))).toBe("http_other");
    expect(classifyTxLegFailure(new DOMException("x", "AbortError"))).toBe("timeout");
    expect(classifyTxLegFailure(new Error("RPC invalid JSON from http://h"))).toBe("garbage");
    expect(classifyTxLegFailure(new Error("RPC batch response not an array from http://h"))).toBe("garbage");
    expect(classifyTxLegFailure(new Error("RPC inconsistent response from http://h: receipt present without a transaction"))).toBe("garbage");
    expect(classifyTxLegFailure(new Error("malformed eth_getTransactionByHash result: from is not hex"))).toBe("garbage");
    expect(classifyTxLegFailure(new Error("RPC error from http://h: {}"))).toBe("other");
    expect(classifyTxLegFailure(Object.assign(new Error("something"), { cause: { code: "ENOTFOUND" } }))).toBe("transport");
    expect(classifyTxLegFailure(new TypeError("fetch failed"))).toBe("transport");
    expect(classifyTxLegFailure("nope")).toBe("other");
  });
});
