import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/weather-dated-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
import { resetWeatherSourcesForTests } from "../src/handlers/weatherCheck";
import { resetArchiveCacheForTests } from "../src/handlers/nasaPowerArchive";
import { buildServer } from "../src/server";

// Real aviationweather.gov METAR body for HECA (the current-observation path), retrieved 2026-11-23.
const heca = readFileSync(join(__dirname, "fixtures/weather-check/metar-heca.json"), "utf8");
// Real Open-Meteo ERA5 daily body for Cairo on 2026-11-01 (the archive path).
const cairo = readFileSync(join(__dirname, "fixtures/weather-archive/cairo-era5.json"), "utf8");

/** Every fetch is stubbed: the station rung reports no record, the archive serves the recorded Cairo day. A dated ask
 *  that reached the current-observation path instead would fetch the METAR URL, so the recorded calls are evidence of
 *  which path answered and not only of what it said. */
function stubBoth(): ReturnType<typeof vi.fn> {
  const f = vi.fn(async (url: unknown) => {
    const u = String(url);
    if (u.includes("ncei")) return new Response("[]");
    if (u.includes("archive-api") || u.includes("open-meteo")) return new Response(cairo);
    if (u.includes("aviationweather")) return new Response(heca);
    return new Response(heca);
  });
  vi.stubGlobal("fetch", f);
  return f;
}

describe("WEATHER_CHECK_TEMPERATURE with a date", () => {
  it("answers the recorded day for that date, not today's observation", async () => {
    resetWeatherSourcesForTests();
    resetArchiveCacheForTests();
    const f = stubBoth();
    const app = buildServer();
    const r = await app.inject({ url: "/v1/weather-check?location=Cairo&date=2026-11-01" });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    // The recorded day, with its own fields.
    expect(body.date).toBe("2026-11-01");
    expect(body.temp_max_c).toBe(29.4);
    expect(body.temp_min_c).toBe(16.6);
    expect(String(body.answer)).toContain("2026-11-01");
    // The archive's own disclosure: retrieval freshness is not when the weather happened, and the served value is the
    // recorded day rather than a live station reading.
    expect(String(body.answer)).toContain("not a measured station record");
    expect(String(body.answer)).not.toContain("METAR");
    // And it is NOT the current observation: no METAR reading, no 90-minute freshness claim.
    expect(body.temperature_c).toBeUndefined();
    expect(body.observed_at).toBeUndefined();
    expect(f.mock.calls.map((c) => String(c[0])).some((u) => u.includes("aviationweather"))).toBe(false);
    await app.close();
  });

  it("leaves a bare ask on the current-observation path, unchanged", async () => {
    resetWeatherSourcesForTests();
    // The fixture METAR is observed 2026-11-22T23:30Z; the current path only serves an observation at most 90 minutes
    // old, so the clock is set to the day the fixture belongs to.
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    const f = stubBoth();
    const app = buildServer();
    const r = await app.inject({ url: "/v1/weather-check?location=HECA" });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(typeof body.temperature_c).toBe("number");
    expect(body.observed_at).toBeTruthy();
    // Not the archive shape: no daily extremes, no recorded-day date.
    expect(body.temp_max_c).toBeUndefined();
    expect(body.temp_min_c).toBeUndefined();
    expect(body.date).toBeUndefined();
    expect(f.mock.calls.map((c) => String(c[0])).some((u) => u.includes("archive-api"))).toBe(false);
    await app.close();
  });

  it("refuses a date the archive cannot hold, naming the date, instead of answering today", async () => {
    resetWeatherSourcesForTests();
    resetArchiveCacheForTests();
    const f = stubBoth();
    const app = buildServer();
    const r = await app.inject({ url: "/v1/weather-check?location=Cairo&date=1939-12-31" });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.reason_code).toBe("DATE_BEFORE_ARCHIVE");
    expect(body.verdict).toBe("unverified");
    expect(String(body.answer)).toContain("1939-12-31");
    // Nothing was read: a refusal that rests on no read must not have made one, and must not carry a temperature.
    expect(f).not.toHaveBeenCalled();
    expect(body.temperature_c).toBeUndefined();
    expect(body.temp_max_c ?? null).toBeNull();
    await app.close();
  });
});
