import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/obs-slow-health-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());
import { recordSlowRequest, SLOW_REQUEST_THRESHOLD_MS } from "../src/core/requestMetrics";
import { __resetProcessStateForTests, processStateSnapshot, registerCacheProbe, sampleProcessState, startProcessStateSampler } from "../src/core/processState";
import { buildServer } from "../src/server";

function capture(): { lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  vi.spyOn(console, "info").mockImplementation((line: unknown) => {
    try { lines.push(JSON.parse(String(line)) as Record<string, unknown>); } catch { /* ignore */ }
  });
  return { lines };
}
const slows = (lines: Record<string, unknown>[]) => lines.filter((l) => l.event === "slow_request");

describe("slow-request records", () => {
  it("a request over the threshold produces exactly one record naming the dominant phase", () => {
    const { lines } = capture();
    recordSlowRequest("/v1/weather-check", 9100, { routing_ms: 4, handler_ms: 8890, serialize_ms: 206 });
    const rows = slows(lines);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: "slow_request", intent: "WEATHER_CHECK_TEMPERATURE", path: "/v1/weather-check", elapsed_ms: 9100, threshold_ms: SLOW_REQUEST_THRESHOLD_MS, dominant_phase: "handler" });
    expect(rows[0].phases).toEqual({ routing_ms: 4, handler_ms: 8890, serialize_ms: 206 });
  });

  it("a request under the threshold produces none", () => {
    const { lines } = capture();
    recordSlowRequest("/v1/tvl", SLOW_REQUEST_THRESHOLD_MS - 1, { routing_ms: 1, handler_ms: 100, serialize_ms: 2 });
    expect(slows(lines)).toHaveLength(0);
    recordSlowRequest("/v1/tvl", SLOW_REQUEST_THRESHOLD_MS, { routing_ms: 1, handler_ms: 1900, serialize_ms: 99 });
    expect(slows(lines)).toHaveLength(1);
  });

  it("the dominant phase follows the measured times, not the route", () => {
    const { lines } = capture();
    recordSlowRequest("/v1/tvl", 5000, { routing_ms: 10, handler_ms: 100, serialize_ms: 4890 });
    expect(slows(lines)[0].dominant_phase).toBe("serialize");
  });
});

describe("/health process state", () => {
  it("carries heap, RSS, active resources and the caches it was given, with a sample timestamp", () => {
    __resetProcessStateForTests();
    registerCacheProbe("tvl_lists", () => ({ entries: 4321, oldest_age_ms: 60000, newest_age_ms: 1000 }));
    const sample = sampleProcessState();
    expect(sample.sampled_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(typeof sample.heap_used_bytes).toBe("number");
    expect(typeof sample.heap_total_bytes).toBe("number");
    expect(typeof sample.rss_bytes).toBe("number");
    expect((sample.caches as Record<string, { entries: number }>).tvl_lists.entries).toBe(4321);
  });

  it("reports the age a cache actually has, not a zero", () => {
    __resetProcessStateForTests();
    registerCacheProbe("seeded", () => ({ entries: 1, oldest_age_ms: 12345, newest_age_ms: 12345 }));
    const sample = sampleProcessState();
    expect((sample.caches as Record<string, { oldest_age_ms: number }>).seeded.oldest_age_ms).toBe(12345);
  });

  it("a probe that throws costs a field and its reason, never the sample", () => {
    __resetProcessStateForTests();
    registerCacheProbe("broken", () => { throw new Error("cache exploded"); });
    const sample = sampleProcessState();
    expect((sample.caches as Record<string, { entries: null; note?: string }>).broken).toMatchObject({ entries: null, note: "cache exploded" });
  });

  it("serves the last sample and never samples on the request path", async () => {
    __resetProcessStateForTests();
    registerCacheProbe("tvl_lists", () => ({ entries: 7, oldest_age_ms: 1, newest_age_ms: 1 }));
    startProcessStateSampler(60_000);
    const before = processStateSnapshot() as Record<string, unknown>;
    expect(before).not.toBeNull();
    const app = await buildServer();
    try {
      const res = await app.inject({ method: "GET", url: "/health" });
      const body = res.json() as Record<string, unknown>;
      expect(body.status).toBe("ok");
      // the sha line keeps its exact shape
      expect(typeof body.git_sha).toBe("string");
      expect(body.process_state).toMatchObject({ sampled_at: before.sampled_at });
      expect((body.process_state as { caches: Record<string, unknown> }).caches).toHaveProperty("tvl_lists");
    } finally { await app.close(); __resetProcessStateForTests(); }
  });
});
