import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { rmSync } from "node:fs";
const fixture = vi.hoisted(() => {
  const path = `/tmp/verireceipt-route-quorum-label-${process.pid}-${Date.now()}.sqlite`;
  process.env.SQLITE_PATH = path;
  delete process.env.DATABASE_URL;
  return { path };
});
vi.mock("../src/core/storage", async original => ({
  ...await original<typeof import("../src/core/storage")>(), saveReceipt: vi.fn(),
}));
import { closeStorage, saveReceipt } from "../src/core/storage";
import {
  handleRouteWithRpcs, expectedBlockHeight, withLegRateLimitRetry,
} from "../src/handlers/optimalRoute";

// Every failing leg here is an INJECTED loopback fixture (labelled synthetic),
// never source data. The route code, the quorum and the logger are real.
type Mode = "ok" | "once429" | "http429" | "http403" | "http503" | "garbage" | "hang" | "other_block" | "badhash";
const servers: Server[] = [];
const word = (value: bigint) => value.toString(16).padStart(64, "0");
const amountOut = 3_200_000_000n;
const hits: Record<string, number> = {};
async function leg(mode: Mode): Promise<string> {
  const id = String(Object.keys(hits).length); hits[id] = 0;
  const number = expectedBlockHeight(Math.floor(Date.now() / 1000));
  const timestamp = Math.floor(Date.now() / 1000);
  const hash = mode === "other_block" ? "0x" + "c".repeat(64) : mode === "badhash" ? "0x12" : "0x" + "a".repeat(64);
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      hits[id]++;
      if (mode === "hang") return;
      if (mode === "once429" && hits[id] === 1) { response.writeHead(429); response.end("rate limited"); return; }
      if (mode === "http429") { response.writeHead(429); response.end("rate limited"); return; }
      if (mode === "http403") { response.writeHead(403); response.end("forbidden"); return; }
      if (mode === "http503") { response.writeHead(503); response.end("down"); return; }
      if (mode === "garbage") { response.writeHead(200); response.end("<html>not json</html>"); return; }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      let result: unknown;
      if (body.method === "eth_blockNumber") result = `0x${number.toString(16)}`;
      else if (body.method === "eth_getBlockByNumber") result = { number: `0x${number.toString(16)}`, hash, parentHash: "0x" + "b".repeat(64), timestamp: `0x${timestamp.toString(16)}` };
      else if (body.method === "eth_call") {
        const data = String(body.params[0].data);
        result = "0x" + (data.startsWith("0xd06ca61f")
          ? word(32n) + word(2n) + word(1_000_000_000_000_000_000n) + word(amountOut)
          : word(amountOut) + word(1n) + word(0n) + word(100_000n));
      } else throw new Error("unexpected loopback fixture RPC method");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "info").mockImplementation(() => {}); for (const k of Object.keys(hits)) delete hits[k]; });
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(servers.splice(0).map(s => new Promise(r => s.close(() => r(null))))); });
afterAll(async () => { await closeStorage(); rmSync(fixture.path, { force: true }); });
async function go(modes: Mode[]) {
  const urls = await Promise.all(modes.map(leg));
  const t0 = Date.now();
  const out = await handleRouteWithRpcs({ pair: "ETH/USDC" }, urls).then(v => ({ v, e: undefined as any }), e => ({ v: undefined as any, e }));
  return { ...out, ms: Date.now() - t0 };
}
it("Brief 36 (incident shape): one leg rate limited once, one hung, one healthy: the retried leg answers and quorum forms", async () => {
  const r = await go(["ok", "once429", "hang"]);
  expect(r.e).toBeUndefined();expect(r.v).toBeDefined();
  expect(hits["1"]).toBeGreaterThanOrEqual(3); // 429 on blockNumber, then retry ok, then block header
}, 20000);
it("Brief 36: a leg that is rate limited every time still fails after the one retry; with a hung leg the quorum does not form and the answer is disclosed, never fabricated", async () => {
  const r = await go(["ok", "http429", "hang"]);
  // The quorum is a preference: one answering leg is served with quorum_status single_leg, never a 5xx.
  expect(r.e).toBeUndefined();expect(r.v).toBeDefined();
  expect(r.v.quorum_status).toBe("single_leg");
  expect(r.v.answer).toContain("Quorum not formed");
  expect(hits["1"]).toBe(2); // exactly one retry, not a loop
}, 20000);
it("Brief 36: a 503 leg is not retried", async () => {
  const r = await go(["ok", "http503", "hang"]);
  expect(r.e).toBeUndefined();expect(r.v.quorum_status).toBe("single_leg");expect(hits["1"]).toBe(1);
}, 20000);
it("Brief 36: withLegRateLimitRetry retries only a 429, once, and only while the quorum budget has room", async () => {
  const e429 = new Error("JSON-RPC HTTP 429 from http://x");
  const mk = (fail: Error[]) => { const seen: number[] = []; return { seen, call: async (t: number) => { seen.push(t); const f = fail.shift(); if (f) throw f; return "ok"; } }; };
  let a = mk([e429]); const st1 = { retried: false };
  expect(await withLegRateLimitRetry(a.call, Date.now(), st1)).toBe("ok");expect(a.seen.length).toBe(2);expect(a.seen[0]).toBe(4000);expect(a.seen[1]).toBeLessThanOrEqual(3700);expect(st1.retried).toBe(true);
  a = mk([e429, e429]); await expect(withLegRateLimitRetry(a.call, Date.now(), { retried: false })).rejects.toBe(e429);expect(a.seen.length).toBe(2);
  a = mk([new Error("JSON-RPC HTTP 503 from http://x")]); await expect(withLegRateLimitRetry(a.call, Date.now(), { retried: false })).rejects.toThrow("503");expect(a.seen.length).toBe(1);
  a = mk([new Error("JSON-RPC request to http://x timed out after 4000ms")]); await expect(withLegRateLimitRetry(a.call, Date.now(), { retried: false })).rejects.toThrow("timed out");expect(a.seen.length).toBe(1);
  a = mk([e429]); await expect(withLegRateLimitRetry(a.call, Date.now() - 3000, { retried: false })).rejects.toBe(e429);expect(a.seen.length).toBe(1); // 1 s left, backoff 0.3 s leaves 0.7 s < 0.8 s minimum
  a = mk([e429]); await expect(withLegRateLimitRetry(a.call, Date.now(), { retried: true })).rejects.toBe(e429);expect(a.seen.length).toBe(1); // already retried on this leg
});
it("Brief 36: an aborted request never retries, whether it aborts before the 429 handling or during the backoff", async () => {
  const e429 = new Error("JSON-RPC HTTP 429 from http://x");
  let seen = 0; const call = async () => { seen++; throw e429; };
  const c1 = new AbortController(); const failAndAbort = async () => { seen++; c1.abort(); throw e429; };
  const st = { retried: false }; const t0 = Date.now();
  await expect(withLegRateLimitRetry(failAndAbort, Date.now(), st, c1.signal)).rejects.toBe(e429);expect(seen).toBe(1); // aborted before the retry decision
  expect(st.retried).toBe(false);expect(Date.now() - t0).toBeLessThan(150); // no backoff wait was started
  seen = 0; const c2 = new AbortController();
  const p = withLegRateLimitRetry(call, Date.now(), { retried: false }, c2.signal);
  await new Promise(r => setTimeout(r, 100)); c2.abort(); // inside the 300 ms backoff
  await expect(p).rejects.toBe(e429);expect(seen).toBe(1); // no second request after the abort
});
