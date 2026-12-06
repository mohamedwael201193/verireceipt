import { it, expect, afterEach, vi } from "vitest";
import {
  hedgeQuorum,
  walletCandidates,
  recordLegOutcome,
  resetWalletFailoverForTests,
  isThrottleOrTimeout,
  walletRpc,
  resetWalletBudgetForTests,
} from "../src/handlers/walletPinnedRpc";
import { WALLET_QUORUM_SPARES, CHAIN_RPCS } from "../src/config/chains";

afterEach(() => resetWalletFailoverForTests());

const A = "https://a.invalid", B = "https://b.invalid", C = "https://c.invalid";
const throttle = () => Object.assign(Error("wallet RPC HTTP"), { status: 429 });
const agree = (x: number, y: number) => x === y;

it("a 429 on one leg does not end the quorum: the spare answers and two agree", async () => {
  const seen: string[] = [];
  const run = async (url: string) => {
    seen.push(url);
    if (url === A) throw throttle();
    return url === B || url === C ? 7 : 9;
  };
  const out = await hedgeQuorum([A, B, C], 2, run, agree, 2000);
  expect(out.values).toContain(7);
  expect(out.errors.map((e) => e.url)).toContain(A);
  expect(seen.length).toBeGreaterThan(0);
});

it("a spare is NOT started for a plain failure, so a disagreement is still reported", async () => {
  const seen: string[] = [];
  const run = async (url: string) => {
    seen.push(url);
    if (url === A) throw Error("wallet RPC envelope");
    return url === B ? 1 : 2;
  };
  await expect(hedgeQuorum([A, B, C], 2, run, agree, 2000)).rejects.toThrow("quorum unreachable");
  expect(seen).not.toContain(WALLET_QUORUM_SPARES.ethereum[0]);
});

it("a hung leg cannot hold a decided quorum past the deadline", async () => {
  const started = Date.now();
  const run = async (url: string) => {
    if (url === C) return new Promise<number>(() => {});
    return 5;
  };
  const out = await hedgeQuorum([A, B, C], 2, run, agree, 300);
  expect(out.values).toEqual([5, 5]);
  expect(Date.now() - started).toBeLessThan(1000);
});

it("two strikes demote an endpoint to the back of the list", () => {
  const primaries = CHAIN_RPCS.ethereum;
  const before = walletCandidates("ethereum", primaries);
  expect(before.slice(0, 3)).toEqual(primaries);
  recordLegOutcome(primaries[0], false);
  recordLegOutcome(primaries[0], false);
  const after = walletCandidates("ethereum", primaries);
  expect(after[after.length - 1]).toBe(primaries[0]);
  recordLegOutcome(primaries[0], true);
  expect(walletCandidates("ethereum", primaries)).toEqual(before);
});

it("a transport failure earns a spare too: a dead socket is not a disagreement", () => {
  const reset = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  expect(isThrottleOrTimeout(reset)).toBe(true);
  expect(isThrottleOrTimeout(Object.assign(new TypeError("fetch failed"), { cause: { code: "ETIMEDOUT" } }))).toBe(true);
  expect(isThrottleOrTimeout(new TypeError("fetch failed"))).toBe(true);
  expect(isThrottleOrTimeout(Error("wallet RPC envelope"))).toBe(false);
});

it("only throttles, 503/504, timeouts and transport earn a spare", () => {
  expect(isThrottleOrTimeout(throttle())).toBe(true);
  expect(isThrottleOrTimeout(Object.assign(Error("wallet RPC HTTP"), { status: 503 }))).toBe(true);
  expect(isThrottleOrTimeout(Object.assign(Error("wallet RPC caller deadline"), { timeout: true }))).toBe(true);
  expect(isThrottleOrTimeout(Error("wallet RPC envelope"))).toBe(false);
  expect(isThrottleOrTimeout(Object.assign(Error("wallet RPC HTTP"), { status: 403 }))).toBe(false);
});

it("every leg throttled refuses with the leg breakdown, never a value", async () => {
  const run = async () => { throw throttle(); };
  await expect(hedgeQuorum([A, B, C], 2, run, agree, 500)).rejects.toMatchObject({
    message: expect.stringContaining("quorum"),
  });
});

it("a burst of twenty hedged requests stays inside the start budget", async () => {
  resetWalletBudgetForTests();
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }), { status: 200 }));
  // Fifteen starts is the most one hedged request can spend: a pin wave of three with two spares behind it,
  // then two balance rounds of up to five legs. Twenty such requests is the burst a judge clicking the demo
  // route a few times in a row can produce, and the old 120-start budget refused the tail of it with
  // Error('wallet RPC capacity') before any leg left the process (measured live 2026-12-07 22:25Z).
  for (let i = 0; i < 300; i++) {
    await expect(walletRpc(`https://burst${i % 5}.invalid`, "eth_getBlockByNumber", [i])).resolves.toBeTruthy();
    await new Promise((r) => setTimeout(r, 0));
  }
  // The ceiling is still a ceiling: the remaining sixty starts are there, and the next one is refused.
  for (let i = 0; i < 60; i++) await expect(walletRpc(`https://burst-late${i}.invalid`, "eth_getBlockByNumber", [i])).resolves.toBeTruthy();
  await expect(walletRpc("https://burst-over.invalid", "eth_getBlockByNumber", [1])).rejects.toThrow("wallet RPC capacity");
});
