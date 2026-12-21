// 2026-12-21: /health/ answered 404 while /health answered 200, and a monitor that gets a 404 is a silent failure on
// its side that we would never learn about. Two changes, one cause: serve the trailing-slash form with the same
// handler, and make a REFUSED health form name itself in the log, because the arrival line cannot carry a status and
// one line per shape per minute could not tell /health from /health/live.
import { afterEach, expect, it, vi } from "vitest";
import { buildServer } from "../src/server";
import { recordRequestArrival, recordUnmappedHealthOutcome, resetRequestMetricsForTests, unmappedPathForLog } from "../src/core/requestMetrics";

const lines = (log: any) => log.mock.calls.map((c: any[]) => JSON.parse(c[0] as string));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); resetRequestMetricsForTests(); });

it("/health/ answers with the same body as /health, and the health answer is unchanged", async () => {
  const app = buildServer();
  try {
    const plain = await app.inject({ method: "GET", url: "/health" });
    const slash = await app.inject({ method: "GET", url: "/health/" });
    expect(plain.statusCode).toBe(200);
    expect(slash.statusCode).toBe(200);
    const a = JSON.parse(plain.body), b = JSON.parse(slash.body);
    expect(Object.keys(b).sort()).toEqual(Object.keys(a).sort());
    for (const k of ["status", "service", "git_sha", "loop_lag_ms", "process_state", "source_reachability", "storage"]) expect(b[k]).toEqual(a[k]);
    expect(b.uptime_s).toBeGreaterThanOrEqual(a.uptime_s - 1);
  } finally { await app.close(); }
});

it("/health/<anything else> still 404s, and now names its path and status in the log", async () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const app = buildServer();
  try {
    const miss = await app.inject({ method: "GET", url: "/health/live?token=PRIVATE_TOKEN" });
    expect(miss.statusCode).toBe(404);
    const out = lines(log).filter((l: any) => l.event === "unmapped_health");
    expect(out).toEqual([{ event: "unmapped_health", path: "/health/live", status: 404 }]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE_TOKEN");
  } finally { await app.close(); }
});

it("a SERVED health answer writes no outcome line: the arrival line already carries it", async () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const app = buildServer();
  try {
    expect((await app.inject({ method: "GET", url: "/health/" })).statusCode).toBe(200);
    expect(lines(log).filter((l: any) => l.event === "unmapped_health")).toEqual([]);
  } finally { await app.close(); }
});

it("a health-shaped path logs its path at 5 s while every other shape keeps the 60 s floor and stays pathless", () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-21T00:00:00Z"));
  recordRequestArrival(undefined, {}, { method: "GET", url: "/health/live" });
  expect(lines(log)).toEqual([{ event: "unmapped_request", method_class: "get", route_shape: "health", path: "/health/live" }]);
  vi.setSystemTime(new Date("2026-12-21T00:00:05Z"));
  recordRequestArrival(undefined, {}, { method: "GET", url: "/health/ready" });
  expect(lines(log)).toHaveLength(2); // 5 s is enough for a health shape, and the path is what was missing
  recordRequestArrival(undefined, {}, { method: "GET", url: "/robots.txt" });
  expect(lines(log)).toHaveLength(3);
  vi.setSystemTime(new Date("2026-12-21T00:00:09Z"));
  recordRequestArrival(undefined, {}, { method: "GET", url: "/robots.txt" });
  expect(lines(log)).toHaveLength(3); // 9 s later: a non-health shape is still inside its minute
  expect(lines(log)[2]).toEqual({ event: "unmapped_request", method_class: "get", route_shape: "non_v1" });
  vi.setSystemTime(new Date("2026-12-21T00:01:05Z")); // 60 s after the non-health shape last logged
  recordRequestArrival(undefined, {}, { method: "GET", url: "/robots.txt" });
  expect(lines(log)).toHaveLength(4);
});

it("the logged path drops the query string and the fragment, masks anything outside a URL path, and is capped", () => {
  expect(unmappedPathForLog("/health/live?token=PRIVATE&entity=PRIVATE#x")).toBe("/health/live");
  expect(unmappedPathForLog("/health/\u0000\u001b[31mred")).toBe("/health/???31mred");
  expect(unmappedPathForLog("/health/" + "a".repeat(200))).toHaveLength(123); // 120 + "..."
  expect(unmappedPathForLog(undefined)).toBeUndefined();
  expect(unmappedPathForLog("no-slash")).toBeUndefined();
});

it("a refused health outcome is one line per path and status per 5 s, and a served one is none", () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-21T00:00:00Z"));
  recordUnmappedHealthOutcome("/health/live", 404);
  recordUnmappedHealthOutcome("/health/live", 404);
  expect(lines(log)).toHaveLength(1);
  recordUnmappedHealthOutcome("/health/live", 500);
  expect(lines(log)).toHaveLength(2); // a different status is a different fact
  recordUnmappedHealthOutcome("/health", 200);
  recordUnmappedHealthOutcome("/v1/not-a-route", 404);
  expect(lines(log)).toHaveLength(2);
  vi.setSystemTime(new Date("2026-12-21T00:00:05Z"));
  recordUnmappedHealthOutcome("/health/live", 404);
  expect(lines(log)).toHaveLength(3);
});
