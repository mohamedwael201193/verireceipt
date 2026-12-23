// EARLY QUORUM RESOLUTION (main 23 Dec 18:24Z). fetchRound used to await EVERY leg before resolveQuorum looked at
// any, so one silent host cost the whole RPC_TIMEOUT_MS budget even when two legs had already agreed: the 16:18:56Z
// ask was 12,498 ms, of which 12,000 was a leg that never answered.
//
// THE DESIGN CONSTRAINT IS THE FIRST TEST: early resolution fires on two legs agreeing at the SAME BLOCK HEIGHT, which
// is stricter than the quorum rule (agreement on the value wherever the legs stand). It must never take the first two
// answers, and it must never serve a value the full round would have refused. Height selection and the disagreement
// sentence keep describing the legs in hand.
//
// RPC_TIMEOUT_MS is read at module load, so it is set before the handler import: 1500 ms makes "waited for the budget"
// and "resolved early" distinguishable in a test that does not take twelve seconds.
process.env.RPC_TIMEOUT_MS = "1500";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync } from "fs";
import { join, resolve } from "path";

const SCRATCH_PARENT = resolve(process.cwd(), "..", "tmp");
mkdirSync(SCRATCH_PARENT, { recursive: true });
process.env.SQLITE_PATH = join(mkdtempSync(join(SCRATCH_PARENT, "gas-early-")), "verireceipt.sqlite");

import { CHAIN_RPCS } from "../src/config/chains";
import { handleGasPrice } from "../src/handlers/gasPrice";

type Leg = { kind: "ok"; value: string; height?: string } | { kind: "hang" } | { kind: "err" } | { kind: "slow"; ms: number };

function stub(legs: Record<string, Leg>): void {
  const fetchStub = async (url: unknown, init?: { body?: string; signal?: AbortSignal }) => {
    if (String(url).includes("api.coinbase.com")) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: { base: "ETH", currency: "USD", amount: "3000" } }) } as Response;
    }
    const body = String(init?.body ?? "");
    if (body.includes("eth_blockNumber")) {
      // The height is PER LEG, taken from that leg's own entry: a stub that answered one height for every leg would
      // make the different-heights case indistinguishable from the same-height one, and the constraint test would pass
      // for the wrong reason.
      const own = legs[String(url)];
      const height = own && own.kind === "ok" ? (own.height ?? "0x1000000") : "0x1000000";
      return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: height }) } as Response;
    }
    if (body.includes("eth_getBlockByNumber") || body.includes("eth_maxPriorityFeePerGas")) throw new Error("no context in this test");
    const leg = legs[String(url)];
    if (!leg) throw new Error(`unexpected fetch to ${String(url)}`);
    if (leg.kind === "hang") {
      // A silent host still respects the leg's abort budget: the point of the case is that the ROUND waits for it,
      // not that the process hangs forever.
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    if (leg.kind === "err") throw new Error("socket hangup");
    if (leg.kind === "slow") {
      // Answers nothing, but settles after ms: the round can only finish after it, so an early resolution would show
      // up as a much shorter elapsed time.
      await new Promise((r) => setTimeout(r, leg.ms));
      throw new Error("slow leg never answered");
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: leg.value }) } as Response;
  };
  vi.stubGlobal("fetch", fetchStub);
}

afterEach(() => vi.unstubAllGlobals());

const ETH = CHAIN_RPCS.ethereum; // 3 legs

describe("early quorum resolution: same-height agreement, never the first two answers", () => {
  it("does NOT resolve early when two legs agree in value at DIFFERENT heights - it waits for the round", async () => {
    stub({
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00", height: "0x1000000" },
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00", height: "0xffffff" },
      [ETH[2]]: { kind: "slow", ms: 900 },
    });
    const t0 = Date.now();
    const res = (await handleGasPrice({ chain: "ethereum" })) as Record<string, unknown>;
    const elapsed = Date.now() - t0;
    // An early resolution would have returned after the 300 ms grace; no early trigger means the round waited for the
    // third leg to settle at 900 ms.
    expect(elapsed).toBeGreaterThan(700);
    expect(res.gas_price_gwei).toBe(1);
    // The heights still describe the answer: the two agreeing legs were at different blocks.
    expect(String((res.receipt as { quorum_votes?: string }).quorum_votes ?? "")).toMatch(/earlier height|later height/);
  }, 20000);

  it("resolves a short grace after two legs agree at the SAME height, not the full budget", async () => {
    stub({
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00", height: "0x1000000" },
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00", height: "0x1000000" },
      [ETH[2]]: { kind: "hang" },
    });
    const t0 = Date.now();
    const res = (await handleGasPrice({ chain: "ethereum" })) as Record<string, unknown>;
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1200);
    expect(res.gas_price_gwei).toBe(1);
    // Two of three answered, and the answer says so rather than claiming a three-way quorum - AND it says the round
    // stopped waiting, so a reader can tell a slow leg from a disagreeing one.
    const votes = String((res.receipt as { quorum_votes?: string }).quorum_votes ?? "");
    expect(votes).toContain("2/3");
    // The sentence says how many were dropped in words a reader would use: one source, not "1 of 3 sources were".
    expect(votes).toContain("one source was not awaited");
    expect(votes).not.toContain("1 of 3");
  }, 20000);

  it("a healthy round still counts all three legs, so the grace does not downgrade a full vote", async () => {
    stub({
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00", height: "0x1000000" },
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00", height: "0x1000000" },
      [ETH[2]]: { kind: "ok", value: "0x3b9aca00", height: "0x1000000" },
    });
    const res = (await handleGasPrice({ chain: "ethereum" })) as Record<string, unknown>;
    expect(res.gas_price_gwei).toBe(1);
    expect(String((res.receipt as { quorum_votes?: string }).quorum_votes ?? "")).toContain("3/3");
    expect(res.confidence).toBe(1.0);
  }, 20000);

  // THE TIMER ASSERTION (main 23 Dec 18:57Z). clearTimeout had no behavioural guard: with the line deleted the suite
  // stayed green, because nothing observable depended on the handle. Fake timers make the handle observable - the
  // healthy path is the one that CREATES the grace timer (the second leg agreeing at one height starts it) and then
  // resolves through everyLegSettled first, so a live handle here is exactly the timer that would fire 300 ms later on
  // an already-settled promise. Every leg's abort budget must be cleared too, which is the same assertion.
  it("a healthy round leaves no timer behind: the grace timer and each leg's budget are cleared", async () => {
    stub({
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00", height: "0x1000000" },
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00", height: "0x1000000" },
      [ETH[2]]: { kind: "ok", value: "0x3b9aca00", height: "0x1000000" },
    });
    vi.useFakeTimers();
    try {
      const res = (await handleGasPrice({ chain: "ethereum" })) as Record<string, unknown>;
      expect(res.gas_price_gwei).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  }, 20000);

  // WHERE EACH LEG SETTLES, NOT WHERE THE LOG IS WRITTEN (main 23 Dec 18:57Z). The old log stamped every answered leg
  // with the ROUND's duration (301, 301 for a pair that settled at once) and the dropped leg with null: a plausible
  // wrong number for the legs it did report, and none for the only interesting one. The assertions are relative to
  // round_ms on purpose - an absolute bound would turn machine speed into the subject of the test.
  it("records each leg where it settles, and logs the dropped leg's late offset", async () => {
    stub({
      [ETH[0]]: { kind: "ok", value: "0x3b9aca00", height: "0x1000000" },
      [ETH[1]]: { kind: "ok", value: "0x3b9aca00", height: "0x1000000" },
      [ETH[2]]: { kind: "slow", ms: 900 },
    });
    const events: Record<string, unknown>[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      try {
        events.push(JSON.parse(String(line)) as Record<string, unknown>);
      } catch {
        /* another module's log line: not ours to parse */
      }
    });
    try {
      const res = (await handleGasPrice({ chain: "ethereum" })) as Record<string, unknown>;
      expect(res.gas_price_gwei).toBe(1);
      const round = events.find((e) => e.event === "gas_round");
      expect(round).toBeDefined();
      const settle = (round as { settle_ms: (number | null)[] }).settle_ms;
      const roundMs = Number((round as { round_ms: number }).round_ms);
      // The input's own shape first: three legs polled, three offsets reported.
      expect(settle).toHaveLength(3);
      expect(roundMs).toBeGreaterThanOrEqual(250); // the round really did stop a grace after the pair
      // The two legs that answered settled at once - far short of the round's own duration. A log-time stamp would put
      // both at roundMs and would "prove" that legs settle at 300 ms.
      expect(settle[0]).toBeLessThan(roundMs - 100);
      expect(settle[1]).toBeLessThan(roundMs - 100);
      // The leg the round stopped waiting for is not counted as answered, and is not given a number it does not have.
      expect((round as { answered: number }).answered).toBe(2);
      expect(settle[2]).toBeNull();
      // Its late arrival is logged with both offsets: how long after the early resolution it would have answered is the
      // number that makes the 300 ms grace derivable rather than merely safe.
      await new Promise((r) => setTimeout(r, 800));
      const late = events.find((e) => e.event === "gas_leg_late");
      expect(late).toBeDefined();
      expect(late!.answered).toBe(false);
      expect(Number(late!.early_at_ms)).toBeGreaterThanOrEqual(250);
      expect(Number(late!.settled_ms)).toBeGreaterThanOrEqual(700);
    } finally {
      spy.mockRestore();
    }
  }, 20000);
});
