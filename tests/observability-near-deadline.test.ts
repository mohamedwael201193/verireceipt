// The two numbers a mean cannot give (2026-12-15).
//
// WHY: /health carried arrived/completed/in_flight/max/mean/statuses per intent, so "how many answers landed within
// 500 ms of the ceiling" was not derivable anywhere, and estimating it from a mean is worse than not having it. At the
// time of writing AR shows max 9,010.4 ms against a 9,000 ms budget with 39 of 39 answered 200: at least one answer
// spent its entire budget and nobody could say whether that was one request or fifteen. These tests pin the counters,
// the bounded refusal map, and the fact that /health still answers with them present.
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

process.env.SQLITE_PATH = join(mkdtempSync("/tmp/obs-deadline-"), "receipts.sqlite");

import { budgetMsFor } from "../src/core/requestBudget";
import { feedReadRefusalSnapshot, recordFeedReadRefusal, recordRequestCompletion, requestMetricsSnapshot, resetRequestMetricsForTests } from "../src/core/requestMetrics";
import { buildServer } from "../src/server";

afterEach(() => { resetRequestMetricsForTests(); });

const ROUTE = "/v1/reserve-attestation";
const INTENT = "ASSET_RESERVE_ATTESTATION_GENERAL";

describe("near-deadline answers are counted, not averaged", () => {
  it("counts an answer inside 500 ms of its budget and one that spends it all", () => {
    const budget = budgetMsFor(INTENT);
    recordRequestCompletion(ROUTE, 200, budget - 200);   // near deadline
    recordRequestCompletion(ROUTE, 200, budget + 10);    // spent the whole budget
    recordRequestCompletion(ROUTE, 200, 100);            // ordinary
    const row = requestMetricsSnapshot()[INTENT] as Record<string, number>;
    expect(row.near_deadline).toBe(1);
    expect(row.over_budget).toBe(1);
    expect(row.completed).toBe(3);
  });
  it("puts each boundary on the side it belongs to", () => {
    const budget = budgetMsFor(INTENT);
    recordRequestCompletion(ROUTE, 200, budget);        // exactly the budget is over it, not near it
    recordRequestCompletion(ROUTE, 200, budget - 500);  // exactly 500 ms short is near
    recordRequestCompletion(ROUTE, 200, budget - 501);  // one ms further out is neither
    const row = requestMetricsSnapshot()[INTENT] as Record<string, number>;
    expect(row.over_budget).toBe(1);
    expect(row.near_deadline).toBe(1);
    expect(row.completed).toBe(3);
  });
  it("keeps the counters per intent rather than per service", () => {
    recordRequestCompletion(ROUTE, 200, budgetMsFor(INTENT) - 100);
    recordRequestCompletion("/v1/cve", 200, 20);
    const snap = requestMetricsSnapshot();
    expect((snap[INTENT] as Record<string, number>).near_deadline).toBe(1);
    expect((snap.CVE_LOOKUP_CVSS as Record<string, number>).near_deadline).toBe(0);
  });
});

describe("a refusal before any request is made leaves a trace", () => {
  it("records feed, leg and selector with the holder's age", () => {
    recordFeedReadRefusal("WBTC", "eth.drpc.org", "0xfeaf968c", 9012);
    const snap = feedReadRefusalSnapshot() as { total: number; by_feed_leg_selector: Record<string, { count: number; last_holder_age_ms: number }> };
    expect(snap.total).toBe(1);
    const row = snap.by_feed_leg_selector["WBTC|eth.drpc.org|0xfeaf968c"];
    expect(row.count).toBe(1);
    expect(row.last_holder_age_ms).toBe(9012);
  });
  it("is bounded, so a broken feed cannot grow it without limit", () => {
    for (let i = 0; i < 200; i += 1) recordFeedReadRefusal(`F${i}`, "leg", "0x1");
    const snap = feedReadRefusalSnapshot() as { by_feed_leg_selector: Record<string, unknown> };
    expect(Object.keys(snap.by_feed_leg_selector).length).toBeLessThanOrEqual(64);
  });
});

describe("/health serves both without work on the request path", () => {
  it("carries the counters and still answers 200", async () => {
    recordRequestCompletion(ROUTE, 200, budgetMsFor(INTENT) + 1);
    recordFeedReadRefusal("WBTC", "eth.drpc.org", "0xfeaf968c", 9002);
    const app = buildServer();
    const r = await app.inject({ method: "GET", url: "/health" });
    expect(r.statusCode).toBe(200);
    const body = r.json() as Record<string, any>;
    expect(body.status).toBe("ok");
    expect(body.requests[INTENT].over_budget).toBe(1);
    expect(body.feed_read_refusals.total).toBe(1);
    await app.close();
  });
});

describe("the refusal counter counts something in production today", () => {
  it("a second identical read refused by the in-flight set is counted, with an unknown holder age", async () => {
    const { resetReserveFeedReadsForTests, handleReserveAttestation } = await import("../src/handlers/reserveAttestation");
    const { recordRequestArrival } = await import("../src/core/requestMetrics");
    resetRequestMetricsForTests();
    resetReserveFeedReadsForTests();
    vi.useFakeTimers();
    const never: Promise<Response> = new Promise<Response>(() => {});
    vi.stubGlobal("fetch", async () => await never);
    const a = handleReserveAttestation({ asset: "WBTC" }).catch((e) => e);
    const b = handleReserveAttestation({ asset: "WBTC" }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(9001);
    await Promise.all([a, b]);
    vi.useRealTimers();
    resetReserveFeedReadsForTests();
    const snap = feedReadRefusalSnapshot() as { total: number; by_feed_leg_selector: Record<string, { count: number; last_holder_age_ms: number }> };
    // This is the mechanism the lease will replace: the second read is refused before any request is made. The counter
    // must see it on the code that is live today, or the 10:28Z field would be a permanent zero.
    expect(snap.total).toBeGreaterThan(0);
    const entry = Object.entries(snap.by_feed_leg_selector)[0];
    expect(entry[0].startsWith("WBTC|")).toBe(true);
    // The old set keeps no start time, so the age is -1 (unknown) rather than a zero that would read as a live holder.
    expect(entry[1].last_holder_age_ms).toBe(-1);
    void recordRequestArrival;
  }, 30000);
});
