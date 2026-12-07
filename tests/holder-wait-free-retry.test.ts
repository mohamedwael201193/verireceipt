// A transient indexer failure is retried once, wait-free, inside the cache layer. These pins hold the
// boundary: which classes retry, which never do, and the exact provider cost of each.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cachedHolderBody, holderRetryStats, resetHolderCacheForTests, setRateLimitCooldownForTests } from "../src/handlers/holderSourceCache";
const accept = (_body: string) => {};
const raw = readFileSync(join(__dirname, "fixtures/holder-gecko/base-usdc.json"), "utf8");
beforeEach(() => { resetHolderCacheForTests(); vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T13:00:00Z")); });
afterEach(() => vi.useRealTimers());
async function settle<T>(p: Promise<T>): Promise<T> { await vi.runAllTimersAsync(); return p; }
describe("wait-free retry on the transient class", () => {
  it("a fast transport failure then a success serves the real body, at two provider calls", async () => {
    let calls = 0;
    const load = vi.fn(async () => { calls++; if (calls === 1) throw new TypeError("fetch failed"); return raw; });
    const out = await settle(cachedHolderBody("retry-ok", load, accept));
    expect(out.body).toBe(raw);
    expect(load).toHaveBeenCalledTimes(2);
    expect(holderRetryStats.retries).toBe(1);
  });
  it("a fast 5xx then a success serves the real body, at two provider calls", async () => {
    let calls = 0;
    const load = vi.fn(async () => { calls++; if (calls === 1) throw Object.assign(new Error("bad gateway"), { status: 502 }); return raw; });
    expect((await settle(cachedHolderBody("retry-5xx", load, accept))).body).toBe(raw);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it("two fast 5xx failures throw, and the retry is visible in the counter", async () => {
    const load = vi.fn(async () => { throw Object.assign(new Error("unavailable"), { status: 503 }); });
    const failed = expect(cachedHolderBody("retry-fail", load, accept)).rejects.toThrow("unavailable");
    await settle(failed);
    expect(load).toHaveBeenCalledTimes(2);
    expect(holderRetryStats.retries).toBe(1);
  });
  it("a persistent 429 gets exactly one backed-off re-read (never wait-free), then fails", async () => {
    const load = vi.fn(async () => { throw Object.assign(new Error("limited"), { status: 429 }); });
    const failed = expect(cachedHolderBody("retry-429", load, accept)).rejects.toThrow("limited");
    await settle(failed);
    expect(load).toHaveBeenCalledTimes(2);
    expect(holderRetryStats.retries).toBe(1);
  });
  it("a 4xx never retries", async () => {
    const load = vi.fn(async () => { throw Object.assign(new Error("forbidden"), { status: 403 }); });
    const failed = expect(cachedHolderBody("retry-403", load, accept)).rejects.toThrow("forbidden");
    await settle(failed);
    expect(load).toHaveBeenCalledTimes(1);
    expect(holderRetryStats.retries).toBe(0);
  });
  it("a body that arrived but cannot be parsed never retries", async () => {
    const load = vi.fn(async () => "not-a-holder-body");
    const validate = () => { throw new Error("bad shape"); };
    const failed = expect(cachedHolderBody("retry-parse", load, validate)).rejects.toThrow("bad shape");
    await settle(failed);
    expect(load).toHaveBeenCalledTimes(1);
    expect(holderRetryStats.retries).toBe(0);
  });
  it("an attempt that consumed its budget is not retried, so a hang never doubles", async () => {
    let calls = 0;
    const load = vi.fn(async () => { calls++; if (calls === 1) { await new Promise((r) => setTimeout(r, 4_000)); throw new TypeError("fetch failed"); } return raw; });
    const p = cachedHolderBody("retry-slow", load, accept).catch((e) => e);
    await vi.advanceTimersByTimeAsync(6_000);
    await p;
    expect(load).toHaveBeenCalledTimes(1);
    expect(holderRetryStats.retries).toBe(0);
  });
  it("a 429 arriving on the retry records the cooldown and owns the reason and the rethrow", async () => {
    // A stale prior observation, so the answered path is exercised: its reason prose is what the caller sees.
    const seed = vi.fn(async () => raw);
    expect((await settle(cachedHolderBody("retry-429-late", seed, accept))).body).toBe(raw);
    await vi.advanceTimersByTimeAsync(6 * 60_000); // past the 5 minute TTL, inside the 10 minute stale window
    let calls = 0;
    const load = vi.fn(async () => {
      calls++;
      if (calls === 1) throw new TypeError("fetch failed");
      throw Object.assign(new Error("limited on retry"), { status: 429 });
    });
    const out = await settle(cachedHolderBody("retry-429-late", load, accept));
    expect(load).toHaveBeenCalledTimes(2);
    expect(holderRetryStats.retries).toBe(1);
    expect(out.body).toBe(raw);
    expect(out.staleReason).toContain("HTTP 429");
    expect(out.staleReason).not.toContain("request failed");
  });
  it("the cooldown a 429 on the retry records gates the next call, at no provider cost", async () => {
    let calls = 0;
    const load = vi.fn(async () => {
      calls++;
      if (calls === 1) throw new TypeError("fetch failed");
      throw Object.assign(new Error("limited on retry"), { status: 429 });
    });
    const failed = expect(cachedHolderBody("retry-429-gate", load, accept)).rejects.toThrow("limited on retry");
    await settle(failed);
    const other = vi.fn(async () => raw);
    const blocked = expect(cachedHolderBody("retry-429-other", other, accept)).rejects.toThrow("cooldown");
    await settle(blocked);
    expect(other).toHaveBeenCalledTimes(0);
  });
  it("a cooldown that lands while the attempt is in flight stops the retry", async () => {
    // Another caller's 429 can arrive between this attempt's start and its retry decision; the retry must
    // check the cooldown itself, because the entry gate ran before the cooldown existed.
    const load = vi.fn(async () => { setRateLimitCooldownForTests(5_000); throw new TypeError("fetch failed"); });
    const failed = expect(cachedHolderBody("retry-cooldown-race", load, accept)).rejects.toThrow("fetch failed");
    await settle(failed);
    expect(load).toHaveBeenCalledTimes(1);
    expect(holderRetryStats.retries).toBe(0);
  });
  it("a retry is not started with less than 500ms of the request budget left", async () => {
    const load = vi.fn(async () => { throw new TypeError("fetch failed"); });
    const failed = expect(cachedHolderBody("retry-headroom", load, accept, Date.now() + 400)).rejects.toThrow("fetch failed");
    await settle(failed);
    expect(load).toHaveBeenCalledTimes(1);
    expect(holderRetryStats.retries).toBe(0);
  });
});
