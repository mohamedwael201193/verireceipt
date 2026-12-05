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
  handleRouteWithRpcs, expectedBlockHeight, classifyLegFailure, quorumElapsedBucket,
} from "../src/handlers/optimalRoute";

// Every failing leg here is an INJECTED loopback fixture (labelled synthetic),
// never source data. The route code, the quorum and the logger are real.
type Mode = "ok" | "http429" | "http403" | "http503" | "garbage" | "hang" | "other_block" | "badhash";
const servers: Server[] = [];
const word = (value: bigint) => value.toString(16).padStart(64, "0");
const amountOut = 3_200_000_000n;
async function leg(mode: Mode): Promise<string> {
  const number = expectedBlockHeight(Math.floor(Date.now() / 1000));
  const timestamp = Math.floor(Date.now() / 1000);
  const hash = mode === "other_block" ? "0x" + "c".repeat(64) : mode === "badhash" ? "0x12" : "0x" + "a".repeat(64);
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      if (mode === "hang") return;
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
async function run(modes: Mode[]) {
  const urls = await Promise.all(modes.map(leg));
  // A failed quorum is answered, not thrown: the run resolves with the envelope and its quorum_status.
  const outcome = await handleRouteWithRpcs({ pair: "ETH/USDC" }, urls).then(v => ({ body: v as any, error: undefined as any }), e => ({ body: undefined as any, error: e }));
  return { ...outcome, urls };
}
function lines(): Array<Record<string, unknown>> {
  return vi.mocked(console.warn).mock.calls
    .map(call => { try { return JSON.parse(String(call[0])); } catch { return undefined; } })
    .filter((line): line is Record<string, unknown> => line?.event === "route_quorum_failed");
}
beforeEach(() => {
  vi.mocked(saveReceipt).mockReset().mockResolvedValue(undefined);
  vi.stubEnv("ROUTE_NO_ROUTE_ENVELOPE", "1");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve()); server.closeAllConnections();
  })));
  vi.unstubAllEnvs(); vi.restoreAllMocks();
});
afterAll(async () => {
  await closeStorage();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(fixture.path + suffix, { force: true });
});

it("two legs answer 429 at once: one labelled line, and the healthy leg is served as a disclosed single-leg answer", async () => {
  const { error, body, urls } = await run(["http429", "http429", "ok"]);
  expect(error).toBeUndefined();
  expect(body.quorum_status).toBe("single_leg");
  // Provenance asserted here as well as in the route suite: the quorum clause must never claim a quorum
  // that did not form, whichever file runs.
  expect(String(body.source)).toContain("with no 2-of-3 agreement formed");
  expect(String(body.source)).not.toContain("quorum-pinned");
  expect(String(body.answer)).toContain("Quorum not formed");
  const found = lines();
  expect(found).toHaveLength(1);
  expect(found[0]).toEqual({
    event: "route_quorum_failed", leg_count: 3, leg_classes: { http_429: 2 },
    leg_positions: { http_429: [0, 1] }, // Brief 36: both legs were retried once (0.3 s) and refused again; the healthy leg had finished by then
    elapsed_ms_bucket: expect.stringMatching(/^le_(100|1000)$/), header_success_count: expect.any(Number),
  });
  // closed vocabulary only: no url, host, port or text anywhere in the line
  const raw = JSON.stringify(found[0]);
  for (const url of urls) expect(raw).not.toContain(url.replace("http://", ""));
  expect(raw).not.toMatch(/127\.0\.0\.1|rate limited|localhost/);
});
it("legs hanging past the quorum budget: timeout classes, bucket at the budget, one leg disclosed", async () => {
  const { error, body } = await run(["hang", "hang", "ok"]);
  expect(error).toBeUndefined();
  expect(body.quorum_status).toBe("single_leg");
  // Provenance asserted here as well as in the route suite: the quorum clause must never claim a quorum
  // that did not form, whichever file runs.
  expect(String(body.source)).toContain("with no 2-of-3 agreement formed");
  expect(String(body.source)).not.toContain("quorum-pinned");
  const [line] = lines();
  expect(lines()).toHaveLength(1);
  const classes = line.leg_classes as Record<string, number>;
  expect((classes.timeout ?? 0) + (classes.timeout_pending ?? 0)).toBe(2);
  expect(line.leg_count).toBe(3);
  expect(["le_4000", "gt_4000"]).toContain(line.elapsed_ms_bucket);
  expect(line.header_success_count).toBe(1);
}, 20000);
it("one garbage leg, one 403, one success: classes counted, success counted, one leg disclosed", async () => {
  const { error, body } = await run(["garbage", "http403", "ok"]);
  expect(error).toBeUndefined();
  expect(body.quorum_status).toBe("single_leg");
  // Provenance asserted here as well as in the route suite: the quorum clause must never claim a quorum
  // that did not form, whichever file runs.
  expect(String(body.source)).toContain("with no 2-of-3 agreement formed");
  expect(String(body.source)).not.toContain("quorum-pinned");
  const [line] = lines();
  // the healthy leg is either still in flight at the early reject (timeout_pending)
  // or already counted as a header success; both are the same one leg.
  const classes = line.leg_classes as Record<string, number>;
  expect(classes.http_403).toBe(1);
  expect(classes.garbage).toBe(1);
  const pending = classes.timeout_pending ?? 0;
  expect(pending + (line.header_success_count as number)).toBe(1);
});
it("a leg with a valid height but a malformed block hash is labelled garbage (header garbage path)", async () => {
  const { error, body } = await run(["badhash", "http429", "ok"]);
  expect(error).toBeUndefined();
  expect(body.quorum_status).toBe("single_leg");
  // Provenance asserted here as well as in the route suite: the quorum clause must never claim a quorum
  // that did not form, whichever file runs.
  expect(String(body.source)).toContain("with no 2-of-3 agreement formed");
  expect(String(body.source)).not.toContain("quorum-pinned");
  expect(lines()[0].leg_classes).toMatchObject({ garbage: 1, http_429: 1 });
});
it("5xx leg class is counted apart from 429", async () => {
  const { error, body } = await run(["http503", "http429", "ok"]);
  expect(error).toBeUndefined();
  expect(body.quorum_status).toBe("single_leg");
  // Provenance asserted here as well as in the route suite: the quorum clause must never claim a quorum
  // that did not form, whichever file runs.
  expect(String(body.source)).toContain("with no 2-of-3 agreement formed");
  expect(String(body.source)).not.toContain("quorum-pinned");
  expect(lines()[0].leg_classes).toMatchObject({ http_5xx: 1, http_429: 1 });
});
it("three healthy legs that agree log nothing and answer", async () => {
  const { error, body } = await run(["ok", "ok", "ok"]);
  expect(error).toBeUndefined();
  expect(body.quorum_status).toBe("quorum_2of3");
  expect(lines()).toHaveLength(0);
});
it("a quorum that forms despite one failed leg logs nothing", async () => {
  const { error } = await run(["ok", "ok", "http429"]);
  expect(error).toBeUndefined();
  expect(lines()).toHaveLength(0);
});
it("legs that answer but disagree: failure line with no leg class, and the disagreement is quantified in the answer", async () => {
  const { error, body } = await run(["ok", "other_block", "garbage"]);
  expect(error).toBeUndefined();
  expect(body.quorum_status).toBe("legs_disagree");
  // Two headers at the same number with different hashes: 0 blocks apart, and the answer names the hash
  // disagreement rather than reporting a zero distance that reads as confusion.
  expect(String(body.answer)).toContain("0 blocks apart but on different block hashes");
  // The provenance line is asserted here too: a guard that only the route file reads is a guard that
  // disappears depending on which file someone runs.
  expect(String(body.source)).toContain("which did not agree on the block header");
  expect(String(body.source)).not.toContain("quorum-pinned");
  expect(lines()).toHaveLength(1);
});
it("a throwing logger cannot change the disclosed answer", async () => {
  vi.mocked(console.warn).mockImplementation(() => { throw new Error("log sink down"); });
  const { error, body } = await run(["http429", "http429", "ok"]);
  expect(error).toBeUndefined();
  expect(body.quorum_status).toBe("single_leg");
  // Provenance asserted here as well as in the route suite: the quorum clause must never claim a quorum
  // that did not form, whichever file runs.
  expect(String(body.source)).toContain("with no 2-of-3 agreement formed");
  expect(String(body.source)).not.toContain("quorum-pinned");
});
it("classifier and bucket edges (injected error objects, labelled)", () => {
  expect(classifyLegFailure(new Error("JSON-RPC HTTP 429 from http://h"))).toBe("http_429");
  expect(classifyLegFailure(new Error("JSON-RPC HTTP 403 from http://h"))).toBe("http_403");
  expect(classifyLegFailure(new Error("JSON-RPC HTTP 500 from http://h"))).toBe("http_5xx");
  expect(classifyLegFailure(new Error("JSON-RPC HTTP 599 from http://h"))).toBe("http_5xx");
  expect(classifyLegFailure(new Error("JSON-RPC HTTP 404 from http://h"))).toBe("http_other");
  expect(classifyLegFailure(new Error("JSON-RPC HTTP undefined from http://h"))).toBe("http_other");
  expect(classifyLegFailure(new Error("JSON-RPC request to http://h timed out after 4000ms"))).toBe("timeout");
  expect(classifyLegFailure(new Error("unparseable JSON-RPC response from http://h: x"))).toBe("garbage");
  expect(classifyLegFailure(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toBe("transport");
  expect(classifyLegFailure(new Error("anything else"))).toBe("other");
  expect(classifyLegFailure("not an error")).toBe("other");
  expect(quorumElapsedBucket(100)).toBe("le_100");
  expect(quorumElapsedBucket(101)).toBe("le_1000");
  expect(quorumElapsedBucket(1000)).toBe("le_1000");
  expect(quorumElapsedBucket(1001)).toBe("le_4000");
  expect(quorumElapsedBucket(4000)).toBe("le_4000");
  expect(quorumElapsedBucket(4001)).toBe("gt_4000");
});

// Brief 12: leg_position indices (injected leg behaviour, labelled synthetic like the rest of this file).
it("leg_positions names the rate limited leg by index, whichever leg it is", async () => {
  const a = await run(["ok", "http429", "http429"]);
  expect(a.error).toBeUndefined();
  expect(a.body.quorum_status).toBe("single_leg");
  const [la] = lines();
  expect((la.leg_positions as Record<string, number[]>).http_429).toEqual([1, 2]);
  vi.mocked(console.warn).mockClear();
  await run(["http429", "http403", "ok"]);
  const [lb] = lines();
  expect((lb.leg_positions as Record<string, number[]>).http_429).toEqual([0]);
  expect(Object.keys(lb.leg_positions as object).every(k => k === "http_429" || k === "timeout_pending")).toBe(true);
  expect(JSON.stringify(lb.leg_positions)).not.toMatch(/http_403|garbage/);
});
it("a leg still pending at the early reject is listed by index, finished timeouts are not", async () => {
  // Brief 36: a 429 leg is retried once, so it is still in flight (pending) when two other legs have already failed outright.
  await run(["http429", "garbage", "http403"]);
  const [l] = lines();
  expect(l.leg_positions).toEqual({ timeout_pending: [0] });
});
it("Brief 36: after its one retry a rate limited leg is listed as http_429, a healthy leg is not listed", async () => {
  await run(["http429", "http429", "ok"]);
  const [l] = lines();
  expect(l.leg_positions).toEqual({ http_429: [0, 1] });
});
