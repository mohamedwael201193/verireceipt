// A MISS NAMES WHAT HAPPENED, NOT WHAT WE HOLD (2026-12-23). Live on 40f1c1ae, an ask for N.Y.C. at 2026-12-05T12:00Z
// answered "the cache for N.Y.C. starts at 2026-12-19T20:30:00.000Z and the requested interval is earlier than that",
// which blamed our cache for a gap that belongs to NYISO: its realtime archive retains about ten days and that date is
// older than the archive. The dated fetch had already run and found nothing, and the sentence never said so.
//
// Three facts, three sentences: the publisher no longer serves that date, the file was read and carries no row for the
// interval, or the fetch failed. The cache-range sentence stays for the case it was written for, a miss where no live
// fetch ran at all.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/storage", () => ({
  getGridPrice: vi.fn(async () => null),
  getGridRange: vi.fn(async () => ({ oldest: "2026-12-19T20:30:00.000Z", newest: "2026-12-23T10:00:00.000Z" })),
  getGridRevalidate: vi.fn(async () => null),
  markGridRevalidateAttempt: vi.fn(async () => undefined),
  saveGridPrice: vi.fn(async () => undefined),
  saveReceipt: vi.fn(async () => undefined),
}));

import { handleGridPrice } from "../src/handlers/gridPrice";

const HEADER =
  '"Time Stamp","Name","PTID","LBMP ($/MWHr)","Marginal Cost Losses ($/MWHr)","Marginal Cost Congestion ($/MWHr)"';
const OLD_HOUR = "2026-12-05T12:00:00.000Z";

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

const ask = (q: Record<string, string>) => handleGridPrice(q) as Promise<Record<string, any>>;

describe("a cache miss says which of the three things happened", () => {
  it("a dated file the publisher no longer serves is named as retention, not as our cache", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 404 })));
    const out = await ask({ node_or_zone: "N.Y.C.", interval_start: OLD_HOUR });
    expect(out.reason_code).toBe("GRID_CACHE_MISS");
    expect(out.lmp_usd_per_mwh).toBeNull();
    const a = String(out.answer);
    expect(a).toContain("NYISO no longer publishes the realtime file for that date");
    expect(a).toContain("older than the publisher's retained archive");
    // The defect: the cache-start clause must not be used to explain a publisher-side gap.
    expect(a).not.toContain("the cache for N.Y.C. starts at");
  });

  it("a file that exists but carries no row for the interval says exactly that", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response([HEADER, '"12/05/2026 13:05:00","N.Y.C.",61761,20.00,1.00,0.00'].join("\n"), { status: 200 })));
    const out = await ask({ node_or_zone: "N.Y.C.", interval_start: OLD_HOUR });
    expect(out.reason_code).toBe("GRID_CACHE_MISS");
    const a = String(out.answer);
    expect(a).toContain("carries no row for that interval");
    expect(a).not.toContain("no longer publishes");
    expect(a).not.toContain("the cache for N.Y.C. starts at");
  });

  it("a fetch that failed says the fetch failed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("synthetic transport failure"); }));
    const out = await ask({ node_or_zone: "N.Y.C.", interval_start: OLD_HOUR });
    expect(out.reason_code).toBe("GRID_CACHE_MISS");
    const a = String(out.answer);
    expect(a).toContain("the dated fetch for that interval failed");
    expect(a).not.toContain("no longer publishes");
    // What we hold has nothing to do with why the fetch failed, so the coverage clause stays out of this sentence.
    expect(a).not.toContain("the cache for");
  });

  it("a market with no live re-fetch keeps the cache-range sentence, which is what it was written for", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no upstream expected"); }));
    const out = await ask({ node_or_zone: "Elering EE", interval_start: OLD_HOUR });
    expect(out.reason_code).toBe("GRID_CACHE_MISS");
    const a = String(out.answer);
    expect(a).toContain("the cache for");
    expect(a).not.toContain("no longer publishes");
  });
});

describe("the coverage clause does not come and go between identical asks", () => {
  // One request in six dropped the cache-start clause on the live build while nothing about the ask changed: the range
  // read raced a 100 ms timer, and losing the race answered with a shorter sentence. The read is now awaited like every
  // other storage call in the handler, so the same ask answers the same sentence however busy the process is.
  it("answers the same sentence every time when a read that normally wins starts losing the bound", async () => {
    const storage = await import("../src/core/storage");
    const fast = vi.fn(async () => ({ oldest: "2026-12-10T00:00:00.000Z", newest: "2026-12-23T10:00:00.000Z" }));
    const slow = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { oldest: "2026-12-10T00:00:00.000Z", newest: "2026-12-23T10:00:00.000Z" };
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 404 })));
    // First ask reads the range inside the bound, which is the normal case on the live build.
    vi.mocked(storage.getGridRange).mockImplementation(fast as never);
    const first = String((await ask({ node_or_zone: "ZONE_A", interval_start: "2026-12-01T00:00:00.000Z" })).answer);
    expect(first).toContain("2026-12-10");
    // Then the process gets busy and the same read starts losing the bound: the sentence must not change.
    vi.mocked(storage.getGridRange).mockImplementation(slow as never);
    const seen = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const out = await ask({ node_or_zone: "ZONE_A", interval_start: "2026-12-01T00:00:00.000Z" });
      expect(out.reason_code).toBe("GRID_CACHE_MISS");
      seen.add(String(out.answer));
    }
    expect(seen.size).toBe(1);
    expect([...seen][0]).toBe(first);
  }, 30_000);

  it("a node whose range was never read says the coverage could not be read, rather than saying less", async () => {
    const storage = await import("../src/core/storage");
    const slow = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { oldest: "2026-12-10T00:00:00.000Z", newest: "2026-12-23T10:00:00.000Z" };
    });
    vi.mocked(storage.getGridRange).mockImplementation(slow as never);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 404 })));
    // A market with no live re-fetch, so nothing but the coverage read can explain the miss.
    const out = await ask({ node_or_zone: "Elering FI", interval_start: "2026-12-01T00:00:00.000Z" });
    expect(out.reason_code).toBe("GRID_CACHE_MISS");
    expect(String(out.answer)).toContain("could not be read in time");
  }, 30_000);
});
