// THE PAIR: the miss sentence and the typed fetch, on one tree (2026-12-23).
//
// The miss sentence (grid-unserved-market-scope) decides which of three sentences a GRID cache miss gets, and the typed
// NYISO fetch (grid-upstream-classification-v2) decides what "happened" means. Reviewed alone, each looks right; together
// they had one defect: the sentence was chosen by matching "HTTP 404" in a thrown message, so a 404 for a date INSIDE the
// window MIS publishes - a broken path, a fault - would have been answered "NYISO no longer publishes the realtime file
// for that date", which is a true-sounding sentence about the wrong party. These cases pin the pair.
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
import { MIS_PUBLISHED_WINDOW_DAYS } from "../src/jobs/gridIngester";

const HEADER =
  '"Time Stamp","Name","PTID","LBMP ($/MWHr)","Marginal Cost Losses ($/MWHr)","Marginal Cost Congestion ($/MWHr)"';
const DAY = 86_400_000;
/** 2026-12-05T12:00Z, eighteen days back: outside the window MIS publishes. */
const OUTSIDE = "2026-12-05T12:00:00.000Z";

/** An hour-aligned interval `days` back, asserted aligned before it is used as an interval. */
function alignedHoursAgo(days: number): string {
  const d = new Date(Date.now() - days * DAY);
  d.setUTCMinutes(0, 0, 0);
  const iso = d.toISOString().replace(/\.\d{3}Z$/, ".000Z");
  expect(iso.endsWith(":00:00.000Z")).toBe(true);
  return iso;
}

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

const ask = (q: Record<string, string>) => handleGridPrice(q) as Promise<Record<string, any>>;

describe("the miss sentence and the typed fetch agree about which party a miss belongs to", () => {
  it("a 404 outside the published window is retention, said as retention", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 404 })));
    const out = await ask({ node_or_zone: "N.Y.C.", interval_start: OUTSIDE });
    expect(out.reason_code).toBe("GRID_CACHE_MISS");
    expect(out.lmp_usd_per_mwh).toBeNull();
    const a = String(out.answer);
    expect(a).toContain("NYISO no longer publishes the realtime file for that date");
    expect(a).not.toContain("the dated fetch for that interval failed");
  });

  it("a 404 INSIDE the published window is a fault, and is not described as retention", async () => {
    const inside = alignedHoursAgo(2);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 404 })));
    const out = await ask({ node_or_zone: "N.Y.C.", interval_start: inside });
    expect(out.reason_code).toBe("GRID_CACHE_MISS");
    const a = String(out.answer);
    expect(a).toContain("the dated fetch for that interval failed");
    // The defect this file exists for: a broken path must never be reported as the publisher's archive.
    expect(a).not.toContain("no longer publishes");
    // And the fetch failure carries no coverage clause, because what we hold is not why the fetch failed.
    expect(a).not.toContain("the cache for");
  });

  it("a file that was read with no row for the interval says exactly that", async () => {
    const body = [HEADER, '"12/05/2026 13:05:00","N.Y.C.",61761,20.00,1.00,0.00'].join("\n");
    expect(body.split("\n").length).toBe(2);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));
    const out = await ask({ node_or_zone: "N.Y.C.", interval_start: OUTSIDE });
    expect(out.reason_code).toBe("GRID_CACHE_MISS");
    const a = String(out.answer);
    expect(a).toContain("carries no row for that interval");
    expect(a).not.toContain("no longer publishes");
  });

  it("the window constant is what separates the two 404 cases", () => {
    expect(MIS_PUBLISHED_WINDOW_DAYS).toBe(10);
  });
});
