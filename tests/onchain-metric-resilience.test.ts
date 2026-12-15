// BRIEF 25 — ONCHAIN_METRIC_VERIFY resilience: a fallback provider tier that is
// consulted only when the primaries have not reached quorum, and a positive
// cache keyed by the resolved block. Offline only: every body is synthetic and
// labelled here; no network call is made.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
import { handleOnchainMetric, resetMetricCallsForTests, setMetricExtrasForTests } from "../src/handlers/onchainMetric";
import { METRIC_EXTRA_RPCS } from "../src/handlers/onchainMetric";

const address = "0x" + "0".repeat(40);
const hash = "0x" + "a".repeat(64);
const FALLBACK = new Set(Object.values(METRIC_EXTRA_RPCS).flat());
const isFallback = (u: string) => FALLBACK.has(u);
const PRIMARY_HOSTS = [/blastapi/, /drpc/, /mevblocker/];

beforeEach(() => { resetMetricCallsForTests(); setMetricExtrasForTests(); });
afterEach(() => { vi.unstubAllGlobals(); resetMetricCallsForTests(); });

/** Synthetic bodies: every host answers consistently unless `fail` says otherwise. */
function stub(fail: (url: string) => boolean = () => false) {
  const urls: string[] = [];
  const f = vi.fn(async (u: string, o: any) => {
    urls.push(String(u));
    if (fail(String(u))) throw new Error("synthetic provider outage");
    const q = JSON.parse(o.body);
    const result = q.method === "eth_chainId" ? "0x1"
      : q.method === "eth_getBlockByNumber" ? { number: q.params[0] === "finalized" ? "0x100" : "0x" + Number(q.params[0]).toString(16), hash }
      : q.method === "eth_getBalance" ? "0xde0b6b3a7640000"
      : "0x3";
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  });
  vi.stubGlobal("fetch", f);
  return { f, urls };
}

describe("the fallback tier carries a quorum when primaries fail", () => {
  it("survives two primary endpoint failures and still reports a verified value", async () => {
    const down = [0, 1];
    let seen = 0;
    const { urls } = stub((u) => {
      const primary = PRIMARY_HOSTS.some((r) => r.test(u));
      if (!primary) return false;
      const index = seen++;
      return down.includes(index);
    });
    const out = await handleOnchainMetric({ address, block: "100" });
    expect(out.verdict).toBe("verified");
    expect(out.balance_wei).toBe("1000000000000000000");
    expect(urls.some(isFallback)).toBe(true);
  });

  it("uses no fallback host when the primaries already form a quorum", async () => {
    const { urls } = stub();
    const out = await handleOnchainMetric({ address, block: "100" });
    expect(out.verdict).toBe("verified");
    expect(urls.some(isFallback)).toBe(false);
  });

  // Reversed on 2026-12-15: an archive-state failure used to be the one case where the extra tier was never
  // asked, which is the case it exists for. It is asked now; when every source is out of archive state the
  // answer is still the disclosed no_data rather than a value, because no leg was produced.
  it("an archive-state failure asks the fallback tier, and an all-archive scan stays a disclosed no_data", async () => {
    const archive = JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "missing trie node" } });
    const f = vi.fn(async (_u: string, o: any) => {
      const q = JSON.parse(o.body);
      if (q.method === "eth_getBalance") return new Response(archive);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: q.method === "eth_chainId" ? "0x1" : { number: q.params[0] === "finalized" ? "0x100" : "0x64", hash } }));
    });
    vi.stubGlobal("fetch", f);
    const out = await handleOnchainMetric({ address, block: "100" });
    expect(out.status).toBe("no_data");
    expect(out.reason_code).toBe("archive_state_unavailable");
    expect(String(out.answer)).toContain("Archive-block disclosure");
    expect(f.mock.calls.some(([u]) => isFallback(String(u)))).toBe(true);
  });
});

describe("a positive quorum result is cached by the resolved block", () => {
  it("an identical request is served from the cache with its original acquisition time", async () => {
    const { f } = stub();
    const first = await handleOnchainMetric({ address, block: "100" });
    const calls = f.mock.calls.length;
    const second = await handleOnchainMetric({ address, block: "100" });
    expect(f.mock.calls.length).toBe(calls);
    expect(second.served_from_cache).toBe(true);
    expect(second.cache_fetched_at).toBeTruthy();
    expect(second.balance_wei).toBe(first.balance_wei);
    expect((second.receipt as { receipt_id: string }).receipt_id).toBe((first.receipt as { receipt_id: string }).receipt_id);
    expect(String(second.answer)).toContain("Served from a verified quorum read");
  });

  it("a different block is a different key and reads the providers again", async () => {
    const { f } = stub();
    await handleOnchainMetric({ address, block: "100" });
    const calls = f.mock.calls.length;
    const next = await handleOnchainMetric({ address, block: "101" });
    expect(f.mock.calls.length).toBeGreaterThan(calls);
    expect(next.served_from_cache).toBeUndefined();
  });

  it("a different metric is a different key", async () => {
    const { f } = stub();
    await handleOnchainMetric({ address, block: "100", metric: "balance" });
    const calls = f.mock.calls.length;
    await handleOnchainMetric({ address, block: "100", metric: "tx_count" });
    expect(f.mock.calls.length).toBeGreaterThan(calls);
  });

  it("a refusal is never cached", async () => {
    let broken = true;
    const { f } = stub(() => broken);
    expect(await handleOnchainMetric({ address, block: "100" })).toMatchObject({status:'unavailable',measured:false,verdict:'unverified',confidence:0});
    const calls = f.mock.calls.length;
    broken = false;
    const out = await handleOnchainMetric({ address, block: "100" });
    expect(out.verdict).toBe("verified");
    expect(f.mock.calls.length).toBeGreaterThan(calls);
    expect(out.served_from_cache).toBeUndefined();
  });
});

describe("the fallback provider list is metric-only and verified", () => {
  it("every configured chain has at least one fallback host", () => {
    for (const chain of ["ethereum", "base", "arbitrum", "optimism", "polygon", "bsc", "avalanche", "gnosis"]) {
      expect((METRIC_EXTRA_RPCS[chain] ?? []).length).toBeGreaterThan(0);
    }
  });
});

describe("the cache is bounded and never widens a disagreement", () => {
  it("an entry older than the TTL is re-read from the providers", async () => {
    vi.useFakeTimers();
    try {
      const { f } = stub();
      const first = await handleOnchainMetric({ address, block: "100" });
      expect(first.served_from_cache).toBeUndefined();
      const calls = f.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
      const again = await handleOnchainMetric({ address, block: "100" });
      expect(f.mock.calls.length).toBeGreaterThan(calls);
      expect(again.served_from_cache).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it("the oldest entry is evicted once the cache is full", async () => {
    const { f } = stub();
    const key = (i: number) => ({ address: "0x" + i.toString(16).padStart(40, "0"), block: "100" });
    for (let i = 0; i < 256; i++) await handleOnchainMetric(key(i));
    // The first key is still cached: no new provider calls.
    const calls = f.mock.calls.length;
    await handleOnchainMetric(key(0));
    expect(f.mock.calls.length).toBe(calls);
    // One more distinct key evicts it; asking again reads the providers.
    await handleOnchainMetric(key(256));
    const afterFill = f.mock.calls.length;
    const out = await handleOnchainMetric(key(0));
    expect(f.mock.calls.length).toBeGreaterThan(afterFill);
    expect(out.served_from_cache).toBeUndefined();
  }, 60_000);

  it("two complete legs that disagree are a refusal, never a reason to call the fallback tier", async () => {
    let seen = 0;
    const urls: string[] = [];
    const f = vi.fn(async (u: string, o: any) => {
      urls.push(String(u));
      const q = JSON.parse(o.body);
      const primary = PRIMARY_HOSTS.some((r) => r.test(String(u)));
      const index = primary ? seen++ : 0;
      const result = q.method === "eth_chainId" ? "0x1"
        : q.method === "eth_getBlockByNumber" ? { number: q.params[0] === "finalized" ? "0x100" : "0x64", hash }
        : q.method === "eth_getBalance" ? "0x" + (index + 1).toString(16)
        : "0x3";
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    });
    vi.stubGlobal("fetch", f);
    expect(await handleOnchainMetric({ address, block: "100" })).toMatchObject({ reason_code: "METRIC_QUORUM_UNAVAILABLE", measured: false });
    expect(urls.some(isFallback)).toBe(false);
  });

  it("a locally capacity-blocked read still reaches the fallback tier", async () => {
    vi.useFakeTimers();
    try {
      const urls: string[] = [];
      const f = vi.fn((u: string) => { urls.push(String(u)); return new Promise<Response>(() => {}); });
      vi.stubGlobal("fetch", f);
      const hung = Array.from({ length: 6 }, (_, i) =>
        handleOnchainMetric({ address: "0x" + (i + 1).toString(16).padStart(40, "0"), block: "100" }).catch((e) => e));
      await vi.advanceTimersByTimeAsync(1);
      // Every read claims the same ethereum primary URLs, and in-flight ownership
      // is per URL, so after six concurrent reads a seventh collides on all three
      // primaries. The global 16-call cap never engages; the fallback hosts are
      // different URLs, so they are still tried.
      const blocked = await handleOnchainMetric({ address: "0x" + "f".repeat(40), block: "100" }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(9000);
      await Promise.all(hung);
      expect(blocked).toMatchObject({ reason_code: "METRIC_QUORUM_UNAVAILABLE", measured: false });
      expect(urls.some(isFallback)).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});
