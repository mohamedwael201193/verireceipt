// BRIEF 26 — ONCHAIN_METRIC: a slow provider is a provider failure, not the
// global budget; the fallback tier is reachable on timeouts and on local
// capacity collisions; identical concurrent questions share one read.
// Offline only: every body is synthetic and labelled here; no network call.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
import { answerDiagnostics } from "../src/core/answerClass";
import { handleOnchainMetric, METRIC_EXTRA_RPCS, resetMetricCallsForTests } from "../src/handlers/onchainMetric";

const address = "0x" + "0".repeat(40);
const hash = "0x" + "a".repeat(64);
const FALLBACK = new Set(Object.values(METRIC_EXTRA_RPCS).flat());
const isFallback = (u: string) => FALLBACK.has(u);

beforeEach(() => resetMetricCallsForTests());
afterEach(() => { vi.unstubAllGlobals(); resetMetricCallsForTests(); });

/** A provider body; `hang` keeps the request open so the per-call timer fires. */
function body(q: any, block = "0x64") {
  const result = q.method === "eth_chainId" ? "0x1"
    : q.method === "eth_getBlockByNumber" ? { number: q.params[0] === "finalized" ? "0x100" : block, hash }
    : q.method === "eth_getBalance" ? "0xde0b6b3a7640000"
    : "0x3";
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
}

// The count has to come from contact, not from the loop's walk. Once the budget is spent the loop still
// visits every queued URL, and every one of them throws inside call() before any fetch - so a counter placed
// before the call reports sources that were never asked. Here the budget expires during the FIRST contact: one
// request leaves the process, two primaries are never touched, and the sentence must say "of 1". Reverting
// sources_attempted to pendingUrls.length makes this fail 3 against 1.
it("a budget cut reports the sources actually contacted, never the ones queued", async () => {
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const contacted: string[] = [];
    vi.stubGlobal("fetch", async (u: string, o: any) => {
      contacted.push(String(u));
      const q = JSON.parse(o.body);
      now += 10_000; // the budget expires during the first contact
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: q.method === "eth_chainId" ? "0x1" : null }));
    });
    const out = await handleOnchainMetric({ address, block: "100" });
    expect(contacted).toHaveLength(1);
    expect(out.reason_code).toBe("METRIC_QUORUM_UNAVAILABLE");
    expect(out.sources_answered).toBe(0);
    expect(out.sources_attempted).toBe(1);
    expect(String(out.answer)).toContain("0 of 1 sources asked produced a leg");
    expect(String(out.answer)).not.toContain("of 3");
  } finally {
    spy.mockRestore();
    Date.now = realNow;
  }
});

describe("a per-call timeout is a provider failure, not the global budget", () => {
  it("slow primaries fall through to the fallback tier and still reach quorum", async () => {
    vi.useFakeTimers();
    try {
      const urls: string[] = [];
      vi.stubGlobal("fetch", (u: string, o: any) => {
        urls.push(String(u));
        if (isFallback(String(u))) return Promise.resolve(body(JSON.parse(o.body)));
        return new Promise<Response>(() => {}); // primaries never answer
      });
      const pending = handleOnchainMetric({ address, block: "100" });
      await vi.advanceTimersByTimeAsync(9000);
      const out = await pending;
      expect(out.verdict).toBe("verified");
      expect(out.balance_wei).toBe("1000000000000000000");
      expect(urls.some(isFallback)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("a capacity collision on the primary URLs still reaches the fallback tier", async () => {
    vi.useFakeTimers();
    try {
      const urls: string[] = [];
      vi.stubGlobal("fetch", (u: string, o: any) => {
        urls.push(String(u));
        if (isFallback(String(u))) return Promise.resolve(body(JSON.parse(o.body)));
        return new Promise<Response>(() => {});
      });
      // Six reads hold every primary URL; the seventh collides on all of them.
      const hung = Array.from({ length: 6 }, (_, i) =>
        handleOnchainMetric({ address: "0x" + (i + 1).toString(16).padStart(40, "0"), block: "100" }).catch((e) => e));
      await vi.advanceTimersByTimeAsync(1);
      const seventh = handleOnchainMetric({ address: "0x" + "f".repeat(40), block: "100" });
      await vi.advanceTimersByTimeAsync(9000);
      const out = await seventh;
      await Promise.all(hung);
      expect(out.verdict).toBe("verified");
      expect(urls.some(isFallback)).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});

describe("identical concurrent questions share one read", () => {
  it("three identical calls make one provider round and two cache-free joins", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (u: string, o: any) => { urls.push(String(u)); return body(JSON.parse(o.body)); });
    const [a, b, c] = await Promise.all([
      handleOnchainMetric({ address, block: "100" }),
      handleOnchainMetric({ address, block: "100" }),
      handleOnchainMetric({ address, block: "100" }),
    ]);
    // One workflow, and it stops as soon as two providers agree: six calls each.
    expect(urls.length).toBe(12);
    for (const out of [a, b, c]) {
      expect(out.verdict).toBe("verified");
      expect(out.balance_wei).toBe("1000000000000000000");
    }
    expect(answerDiagnostics("ONCHAIN_METRIC_VERIFY_GENERAL", b).answerClass?.concurrent_identical_in_flight).toBe("some");
  });

  it("a later identical call is served by the positive cache, not a new read", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (u: string, o: any) => { urls.push(String(u)); return body(JSON.parse(o.body)); });
    await handleOnchainMetric({ address, block: "100" });
    const calls = urls.length;
    const again = await handleOnchainMetric({ address, block: "100" });
    expect(urls.length).toBe(calls);
    expect(again.served_from_cache).toBe(true);
  });
});

describe("the global budget still owns the deadline label", () => {
  it("a read that spends the whole budget refuses with refusal_reason deadline", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
      const pending = handleOnchainMetric({ address, block: "100" }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(9000);
      const err = await pending;
      expect(answerDiagnostics("ONCHAIN_METRIC_VERIFY_GENERAL", err).answerClass).toMatchObject({
        leg: "none", result: "refused", refusal_reason: "deadline",
      });
    } finally { vi.useRealTimers(); }
  });
});
