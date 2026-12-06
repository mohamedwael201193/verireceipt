// The per-source read is cut at 4.5 s. A source that never answers fails closed with the existing class.
// Controls use the real recorded responses in tests/fixtures/solana-balance (transport stubbed, no network).
import { it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { readSolanaBalance, readSource, resetSolanaPacingForTests, SOLANA_SOURCES } from "../src/handlers/solanaRpc";

const OWNER = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9";
const fx = (n: string): { status: number; body: string } => JSON.parse(readFileSync(`tests/fixtures/solana-balance/${n}.json`, "utf8"));
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { vi.useFakeTimers(); resetSolanaPacingForTests(); warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); warn.mockRestore(); });

/** Never answers; rejects only when the caller aborts. */
const hangUntilAbort: typeof fetch = ((_u: unknown, init?: RequestInit) => new Promise((_res, rej) => {
  init?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
})) as unknown as typeof fetch;

it("a source that never answers is cut at 4500 ms, not before", async () => {
  let done: unknown = null;
  const p = readSource(SOLANA_SOURCES[0], OWNER, null, hangUntilAbort).then((r) => { done = r; });
  await vi.advanceTimersByTimeAsync(4499);
  expect(done).toBeNull();
  await vi.advanceTimersByTimeAsync(2);
  await p;
  expect(done).toEqual({ ok: false, failure: "other" });
});

it("both sources silent: QUORUM_UNREACHABLE, failure class other, within 4.5 s plus pacing margin", async () => {
  const started = Date.now();
  const p = readSolanaBalance(OWNER, "SOL", { fetchImpl: hangUntilAbort });
  const settled = p.then(() => "served", (e) => e);
  await vi.advanceTimersByTimeAsync(4600);
  const err = await settled;
  expect(Date.now() - started).toBeLessThanOrEqual(4700);
  expect(err).toMatchObject({ status: 502, code: "QUORUM_UNREACHABLE" });
  const labels = warn.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.includes("solana_balance_outcome")).map((l: string) => JSON.parse(l));
  expect(labels[0]).toMatchObject({ kind: "native", agree: false, repoll: false, failure_class: "other" });
});

it("control: the recorded real responses still serve instantly and agree", async () => {
  const m = fx("mainnet-solana-native"), pn = fx("publicnode-native");
  const f = (async (u: unknown) => { const r = String(u) === SOLANA_SOURCES[0] ? m : pn; return new Response(r.body, { status: r.status }); }) as unknown as typeof fetch;
  const read = await readSolanaBalance(OWNER, "SOL", { fetchImpl: f });
  expect(read.amount).toBe(66084530729n);
  expect(read.repoll).toBe(false);
});

it("one slow source and one healthy recorded source serves the healthy one at 1/1, disclosed", async () => {
  const pn = fx("publicnode-native");
  const f = ((u: unknown, init?: RequestInit) => String(u) === SOLANA_SOURCES[0]
    ? hangUntilAbort(u as string, init)
    : Promise.resolve(new Response(pn.body, { status: pn.status }))) as unknown as typeof fetch;
  const settled = readSolanaBalance(OWNER, "SOL", { fetchImpl: f }).then((r) => r, (e) => e);
  await vi.advanceTimersByTimeAsync(4600);
  const read: any = await settled;
  expect(read).not.toHaveProperty("status");
  expect(read.sourcesAgreed).toBe(1);
  expect(read.resting).toHaveLength(1);
  expect(read.resting[0].failure).toBe("other");
});
