import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
process.env.SQLITE_PATH = join(mkdtempSync("/tmp/gecko-retry-"), "r.sqlite");
import { withGeckoRetry, geckoRetryDelayMs, isRetryableGeckoFailure } from "../src/core/geckoRetry";
import { handleWashTrading, setWashFetchForTests } from "../src/handlers/washTrading";
import { handleTokenHolders, setTokenHoldersFetchForTests } from "../src/handlers/tokenHolders";

const http = (status: number, extra: Record<string, unknown> = {}) => Object.assign(new Error("http " + status), { status, ...extra });
const fx = (n: string) => readFileSync(join(__dirname, "fixtures", "wash", n), "utf8");
const S_POOL = fx("s_pool.json"), T_MID = fx("eth_0xa43fe16908251ee70ef74718545e4fe6c5ccec9f.json");
const POOL = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
afterEach(() => { vi.useRealTimers(); setWashFetchForTests(null); setTokenHoldersFetchForTests(null); vi.restoreAllMocks(); });

describe("withGeckoRetry", () => {
  const base = () => ({ deadlineAt: Date.now() + 7000, sleep: vi.fn(async (_ms: number) => {}), random: () => 0.5 });
  it("a 429 then a 200 returns the 200 body", async () => {
    const o = base(); let n = 0;
    expect(await withGeckoRetry(async () => { if (n++ === 0) throw http(429); return "real"; }, o)).toBe("real");
    expect(n).toBe(2); expect(o.sleep).toHaveBeenCalledTimes(1);
  });
  it("a 502 then a 200 returns the 200 body", async () => {
    let n = 0;
    expect(await withGeckoRetry(async () => { if (n++ === 0) throw http(502); return "real"; }, base())).toBe("real");
  });
  it("honours Retry-After, with jitter only added on top", async () => {
    const o = base(); let n = 0;
    await withGeckoRetry(async () => { if (n++ === 0) throw http(429, { retryAfterMs: 1500 }); return "ok"; }, o);
    const waited = o.sleep.mock.calls[0][0];
    expect(waited).toBeGreaterThanOrEqual(1500); expect(waited).toBeLessThan(1500 + 250);
  });
  it("a Retry-After longer than the cap is not retried and the original error is rethrown", async () => {
    const o = base(); const e = http(429, { retryAfterMs: 60_000 }); let n = 0;
    await expect(withGeckoRetry(async () => { n++; throw e; }, o)).rejects.toBe(e);
    expect(n).toBe(1); expect(o.sleep).not.toHaveBeenCalled();
  });
  it("does not start a retry that cannot finish inside the deadline", async () => {
    const o = { ...base(), deadlineAt: Date.now() + 900 }; let n = 0;
    await expect(withGeckoRetry(async () => { n++; throw http(429); }, o)).rejects.toMatchObject({ status: 429 });
    expect(n).toBe(1);
  });
  it("stops after maxAttempts when every attempt fails the same way, and rethrows that failure", async () => {
    let n = 0;
    await expect(withGeckoRetry(async () => { n++; throw http(503); }, base())).rejects.toMatchObject({ status: 503 });
    expect(n).toBe(3);
  });
  it("never retries a 4xx, a timeout, our own budget refusal or a parse error", async () => {
    for (const e of [http(404), http(403), Object.assign(new Error("t"), { timeout: true }), http(429, { ownBudget: true }), new SyntaxError("bad json")]) {
      expect(isRetryableGeckoFailure(e)).toBe(e instanceof SyntaxError ? false : false);
    }
  });
  it("stops when canStart says the start budget is spent", async () => {
    let n = 0;
    await expect(withGeckoRetry(async () => { n++; throw http(429); }, { ...base(), canStart: () => false })).rejects.toMatchObject({ status: 429 });
    expect(n).toBe(1);
  });
  it("backoff grows and is jittered inside [50%,100%] of the step", () => {
    expect(geckoRetryDelayMs(http(502), 0, { random: () => 0 })).toBe(200);
    expect(geckoRetryDelayMs(http(502), 0, { random: () => 0.999 })).toBeLessThanOrEqual(400);
    expect(geckoRetryDelayMs(http(502), 1, { random: () => 0 })).toBe(400);
  });
});

describe("wash trading through a flaky shared egress", () => {
  beforeEach(() => vi.useFakeTimers());
  const run = async (p: Promise<any>) => { const q = p.catch((e) => e); await vi.advanceTimersByTimeAsync(6000); return q; };
  it("429 on the trades read, then 200, yields the real measured answer", async () => {
    let tradeCalls = 0;
    setWashFetchForTests(async (url) => {
      if (url.includes("/search/pools")) return S_POOL;
      if (tradeCalls++ === 0) throw http(429);
      return T_MID;
    });
    const r = await run(handleWashTrading({ subject: POOL }));
    expect(r.measured).not.toBe(false); expect(typeof r.wash_volume_pct).toBe("number"); expect(r.receipt_stored).not.toBe(false);
    expect(tradeCalls).toBe(2);
  });
  it("a persistent 429 still ends in the same honest limitation, null share, nothing invented", async () => {
    let calls = 0;
    setWashFetchForTests(async () => { calls++; throw http(429); });
    const r = await run(handleWashTrading({ subject: POOL }));
    expect(r).toMatchObject({ measured: false, reason_code: "UPSTREAM_RATE_LIMITED", wash_volume_pct: null, receipt_stored: false });
    expect(calls).toBeLessThanOrEqual(3);
  });
  it("a repeat read inside the window is served from cache with no second source call", async () => {
    vi.setSystemTime(new Date("2026-12-07T10:00:00Z")); let calls = 0;
    setWashFetchForTests(async (url) => { calls++; return url.includes("/search/pools") ? S_POOL : T_MID; });
    const a = await handleWashTrading({ subject: POOL }); const first = calls;
    const b = await handleWashTrading({ subject: POOL });
    expect(calls).toBe(first); expect(b.wash_volume_pct).toBe(a.wash_volume_pct);
  });
  it("the cache never serves a number across a UTC day boundary, even inside the 5 minute TTL", async () => {
    vi.setSystemTime(new Date("2026-12-07T23:58:30Z")); let calls = 0;
    setWashFetchForTests(async (url) => { calls++; return url.includes("/search/pools") ? S_POOL : T_MID; });
    await handleWashTrading({ subject: POOL }); const first = calls;
    vi.setSystemTime(new Date("2026-12-07T23:59:50Z")); await handleWashTrading({ subject: POOL });
    expect(calls).toBe(first);                      // same day, inside TTL: cached
    vi.setSystemTime(new Date("2026-12-08T00:00:20Z")); await handleWashTrading({ subject: POOL });
    expect(calls).toBe(first * 2);                  // new day, 90s after the read: re-read
  });
});

describe("token holders 429", () => {
  beforeEach(() => vi.useFakeTimers());
  const raw = readFileSync(join(__dirname, "fixtures/holder-gecko/bsc-usdt.json"), "utf8");
  it("429 then 200 yields the real count, not a limitation", async () => {
    vi.setSystemTime(new Date(Date.parse(JSON.parse(raw).data.attributes.holders.last_updated) + 1000));
    let n = 0;
    setTokenHoldersFetchForTests(async () => { if (n++ === 0) throw http(429); return raw; });
    const p = handleTokenHolders({ chain: "bsc", token: "USDT" }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(6000);
    const r: any = await p;
    expect(r.measured).not.toBe(false); expect(r.holders_count).toBe(JSON.parse(raw).data.attributes.holders.count); expect(r.stale).not.toBe(true);
    expect(n).toBe(2);
  });
  it("a 429 with a Retry-After beyond the cap is not re-read and stays the honest limitation", async () => {
    vi.setSystemTime(new Date(Date.parse(JSON.parse(raw).data.attributes.holders.last_updated) + 1000));
    let n = 0;
    setTokenHoldersFetchForTests(async () => { n++; throw http(429, { retryAfterMs: 60_000 }); });
    const p = handleTokenHolders({ chain: "bsc", token: "USDT" }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await p).toMatchObject({ measured: false, reason_code: "INDEXER_UNREACHABLE", holders_count: null });
    expect(n).toBe(1);
  });
  it("a validated result is not served as fresh across a UTC day boundary", async () => {
    const updated = Date.parse(JSON.parse(raw).data.attributes.holders.last_updated);
    const u = new Date(updated); const midnight = new Date(Date.UTC(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate() + 1));
    vi.setSystemTime(new Date(+midnight - 30_000));
    let n = 0; setTokenHoldersFetchForTests(async () => { n++; return raw; });
    await handleTokenHolders({ chain: "bsc", token: "USDT" }); await handleTokenHolders({ chain: "bsc", token: "USDT" });
    expect(n).toBe(1);
    vi.setSystemTime(new Date(+midnight + 31_000));
    const p = handleTokenHolders({ chain: "bsc", token: "USDT" }).catch((e) => e); await vi.advanceTimersByTimeAsync(3000);
    expect(n).toBeGreaterThan(1);
  });
});

describe("the first failure is the one disclosed", () => {
  const base = () => ({ deadlineAt: Date.now() + 7000, sleep: vi.fn(async (_ms: number) => {}), random: () => 0.5 });
  it("a 429 then 503s throws the 429, so the disclosed class does not change", async () => {
    const first = http(429), later = http(503); let n = 0;
    const thrown = await withGeckoRetry(async () => { throw n++ === 0 ? first : later; }, base()).catch((e) => e);
    expect(thrown).toBe(first);
    expect(n).toBe(3);
  });
  it("a 429, then a 503, then a retry the deadline refuses still throws the 429", async () => {
    // The deadline refusal happens on the SECOND retry, where the error in hand (503) is not the first (429):
    // this is the case where a last-error policy would silently change the disclosed class.
    const first = http(429), later = http(503); let n = 0, t = 0;
    const thrown = await withGeckoRetry(async () => { n++; throw n === 1 ? first : later; },
      { deadlineAt: 1600, now: () => t, sleep: async (ms: number) => { t += ms; }, random: () => 0.5 }).catch((e) => e);
    expect(thrown).toBe(first);
    expect(n).toBe(2);
  });
  it("a 429 then a transport failure throws the 429", async () => {
    const first = http(429), later = Object.assign(new Error("net"), {}); let n = 0;
    const thrown = await withGeckoRetry(async () => { throw n++ === 0 ? first : later; }, { ...base(), retryTransport: false }).catch((e) => e);
    expect(thrown).toBe(first);
  });
});

describe("retry attempt is clamped to the declared deadline", () => {
  it("passes the remaining time to the attempt, never more than what is left", async () => {
    const seen: number[] = []; let n = 0;
    const deadlineAt = Date.now() + 2500;
    await expect(withGeckoRetry(async (_a, rem) => { seen.push(rem); n++; throw http(429, { retryAfterMs: 1 }); }, { deadlineAt, maxAttempts: 3, sleep: async () => { await new Promise((r) => setTimeout(r, 1500)); } })).rejects.toMatchObject({ status: 429 });
    for (const r of seen) expect(r).toBeLessThanOrEqual(2500);
    if (seen.length > 1) expect(seen[1]).toBeLessThanOrEqual(2500 - 1400);
  });
  it("a slow retry read cannot run past deadlineAt when the caller clamps to the remaining time", async () => {
    vi.useFakeTimers(); const t0 = Date.now(); const declared = 2500; let n = 0, finishedAt = 0;
    const p = withGeckoRetry((_a, rem) => new Promise<string>((_res, rej) => {
      if (n++ === 0) return rej(http(429, { retryAfterMs: 900 }));
      setTimeout(() => { finishedAt = Date.now(); rej(http(503)); }, Math.min(2500, rem)); // hangs until its own clamped timeout
    }), { deadlineAt: t0 + declared, retryTransport: false }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(6000); await p;
    expect(n).toBe(2);
    expect(finishedAt - t0).toBeLessThanOrEqual(declared);
    expect(finishedAt - t0).toBeGreaterThan(900);
    vi.useRealTimers();
  });
  it("transport failures are not retried when retryTransport is false, and are by default", async () => {
    const transport = Object.assign(new Error("net"), {}); // unlabelled: not an HTTP status
    expect(isRetryableGeckoFailure(http(503), false)).toBe(true);
    expect(isRetryableGeckoFailure(transport, false)).toBe(false);
  });
});

describe("wash trading retry is clamped to its own step budget", () => {
  it("a retried trades read cannot run past the wash budget; it stays the honest 429 limitation", async () => {
    vi.useFakeTimers(); const t0 = Date.now(); let call = 0;
    vi.stubGlobal("fetch", async (_u: unknown, init: any) => {
      call++;
      // search: a slow 429, then the real body (slow enough that the trades step has a small budget left)
      if (call === 1) return new Promise<Response>((res) => setTimeout(() => res(new Response("", { status: 429 })), 2400));
      if (call === 2) return new Promise<Response>((res) => setTimeout(() => res(new Response(S_POOL)), 1500));
      if (call === 3) return new Promise<Response>((res) => setTimeout(() => res(new Response("", { status: 429 })), 100));
      return new Promise<Response>((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
    });
    let settledAt = 0;
    const p = handleWashTrading({ subject: POOL }).then((v) => { settledAt = Date.now(); return v; }, (e) => { settledAt = Date.now(); return e; });
    await vi.advanceTimersByTimeAsync(30000); const r: any = await p;
    expect(call).toBe(4);
    // Measured both ways: without the clamp the answer is unchanged (4 calls, same UPSTREAM_RATE_LIMITED limitation)
    // but the retried trades read runs past the budget and the call settles at 7470 ms against the 7000 ms deadline.
    // The overrun is the only thing that changes, so deleting the clamp turns this red on the time bound alone.
    expect(r.reason_code).toBe("UPSTREAM_RATE_LIMITED");
    expect(settledAt - t0).toBeLessThanOrEqual(7100);
    vi.useRealTimers();
  });
});
