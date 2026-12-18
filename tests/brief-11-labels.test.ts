// Brief 11: weather_check_failed first-cause fields. Fetch behaviour (hang, throw, refusal) is INJECTED and labelled
// synthetic; the METAR body is the real HECA body recorded 2026-11-23 (tests/fixtures/weather-check). Handler and logger are real.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
process.env.SQLITE_PATH = mkdtempSync("/tmp/brief11-") + "/db";
import { handleWeatherCheck, resetWeatherSourcesForTests } from "../src/handlers/weatherCheck";

const warns = (): Array<Record<string, unknown>> => vi.mocked(console.warn).mock.calls
  .map((c) => { try { return JSON.parse(String(c[0])); } catch { return undefined; } })
  .filter((l): l is Record<string, unknown> => l?.event === "weather_check_failed");
const only = (): Record<string, unknown> => { const f = warns(); expect(f).toHaveLength(1); return f[0]; };
beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); resetWeatherSourcesForTests(); });
const call = (location: string): Promise<unknown> => handleWeatherCheck({ location }).then((v) => v, (e) => e);
const CLOSED = new Set(["timeout", "http_429", "http_403", "http_5xx", "http_other", "parse", "other", "budget_exhausted", "concurrency_cap", "network_error"]);
function expectClosed(l: Record<string, unknown>): void {
  const raw = JSON.stringify(l);
  expect(raw).not.toMatch(/https?:|:\/\/|[0-9a-f]{8}|aviationweather|open-meteo|\.com|\.org|\.gov|HE[A-Z]A|Cairo/i);
  for (const k of Object.keys(l.fail_class_counts as object)) expect(CLOSED.has(k)).toBe(true);
  expect(CLOSED.has(String(l.first_fail_class)) || l.first_fail_class === "none").toBe(true);
}
const geo = JSON.stringify({ results: [{ name: "Cairo", latitude: 30.0444, longitude: 31.2357, country: "Egypt", admin1: "Cairo", country_code: "EG" }] });
const stations = (n: number) => JSON.stringify(Array.from({ length: n }, (_v, i) => ({ icaoId: "HE" + String.fromCharCode(65 + i) + "A", lat: 30.1 + i * 0.01, lon: 31.4, siteType: ["METAR"] })));
type M = "hang" | "throw" | "503";
function stub(metar: M, n = 1): void {
  vi.stubGlobal("fetch", (url: unknown) => {
    const u = String(url);
    if (u.startsWith("https://geocoding-api.open-meteo.com/")) return Promise.resolve(new Response(geo, { status: 200 }));
    if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return Promise.resolve(new Response(stations(n), { status: 200 }));
    if (metar === "hang") return new Promise<Response>(() => {});
    if (metar === "throw") return Promise.reject(new TypeError("fetch failed"));
    return Promise.resolve(new Response("x", { status: 503 }));
  });
}

describe("weather_check_failed first-cause fields", () => {
  it("first station times out, later stations are refused for budget: first cause survives", async () => {
    vi.useFakeTimers();
    stub("hang", 3);
    const p = call("Cairo");
    await vi.advanceTimersByTimeAsync(30000);
    expect(await p).toMatchObject({ reason_code: "WEATHER_SOURCES_UNAVAILABLE", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    const l = only();
    expect(l).toMatchObject({ reason: "metar_unreachable", fetch_class: "budget_exhausted", first_fail_class: "timeout",
      station_rank_of_first_fail_bucket: "1", tried_count: "2-3" });
    expect(l.fail_class_counts).toEqual({ timeout: 1, budget_exhausted: 2 });
    expect(l.attempts_started_bucket).toBe("2-3");
    expectClosed(l);
  });
  it("concurrency_cap: four hung reads hold the origin, the fifth is refused unread", async () => {
    vi.useFakeTimers();
    stub("hang");
    const four = [call("HECA"), call("HECB"), call("HECC"), call("HECD")];
    await vi.advanceTimersByTimeAsync(30000);
    await Promise.all(four);
    vi.mocked(console.warn).mockClear();
    const heca = readFileSync(join(__dirname, "fixtures/weather-check/metar-heca.json"), "utf8");
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(heca, { status: 200 })));
    expect(await call("HECE")).toMatchObject({ reason_code: "WEATHER_SOURCES_UNAVAILABLE", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    const l = only();
    expect(l).toMatchObject({ fetch_class: "concurrency_cap", first_fail_class: "concurrency_cap", attempts_started_bucket: "0" });
    expect(l.fail_class_counts).toEqual({ concurrency_cap: 1 });
    expectClosed(l);
  });
  it("network_error: fetch throws before any status and is not our own abort", async () => {
    stub("throw");
    expect(await call("HECA")).toMatchObject({ reason_code: "WEATHER_SOURCES_UNAVAILABLE", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    const l = only();
    // 2026-12-19: a transport error is retried once inside the budget, so the line counts two reads. The FIRST
    // failure still names the class and the budget left at that moment.
    expect(l).toMatchObject({ fetch_class: "network_error", first_fail_class: "network_error", attempts_started_bucket: "2-3",
      station_rank_of_first_fail_bucket: "1", budget_left_at_first_fail_bucket: "le_9000" });
    expect(l.fail_class_counts).toEqual({ network_error: 2 });
    expectClosed(l);
  });
  it("our own abort stays timeout, not network_error (injected fetch that rejects on abort)", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", (_u: unknown, init?: { signal?: AbortSignal }) => new Promise<Response>((_res, rej) => {
      init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
    }));
    const p = call("HECA");
    await vi.advanceTimersByTimeAsync(30000);
    await p;
    const l = only();
    expect(l.fail_class_counts).toEqual({ timeout: 1 });
    expect(l.fetch_class).toBe("timeout");
  });
  it("first failure on the second station ranks 2-3 (first station answered empty)", async () => {
    vi.stubGlobal("fetch", (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) return Promise.resolve(new Response(geo, { status: 200 }));
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return Promise.resolve(new Response(stations(2), { status: 200 }));
      if (u.includes("ids=HEAA")) return Promise.resolve(new Response("[]", { status: 200 }));
      return Promise.resolve(new Response("x", { status: 503 }));
    });
    await call("Cairo");
    expect(only()).toMatchObject({ first_fail_class: "http_5xx", station_rank_of_first_fail_bucket: "2-3", tried_count: "2-3" });
  });
  it("HTTP refusals keep their class and counts", async () => {
    stub("503", 2);
    expect(await call("Cairo")).toMatchObject({ reason_code: "WEATHER_SOURCES_UNAVAILABLE", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    const l = only();
    // 2026-12-19: two stations, each read once and retried once after its 5xx, so four reads on the line.
    expect(l).toMatchObject({ fetch_class: "http_5xx", first_fail_class: "http_5xx", tried_count: "2-3" });
    expect(l.fail_class_counts).toEqual({ http_5xx: 4 });
  });
  it.each([[0, "le_9000"], [6000, "le_4000"], [8500, "le_1000"]])("budget left at first failure after a %s ms refusal is %s (injected slow 503)", async (delay, bucket) => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) return Promise.resolve(new Response(geo, { status: 200 }));
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return Promise.resolve(new Response(stations(1), { status: 200 }));
      return new Promise<Response>((res) => setTimeout(() => res(new Response("x", { status: 503 })), delay));
    });
    const p = call("Cairo");
    await vi.advanceTimersByTimeAsync(30000);
    await p;
    expect(only()).toMatchObject({ first_fail_class: "http_5xx", budget_left_at_first_fail_bucket: bucket });
  });
  it("a throwing logger leaves the error unchanged", async () => {
    vi.mocked(console.warn).mockImplementation(() => { throw new Error("x"); });
    stub("throw");
    expect(await call("HECA")).toMatchObject({ reason_code: "WEATHER_SOURCES_UNAVAILABLE", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
  });
});
