import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/weather-shapes-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); state.failSave = false; resetModelCacheForTests(); });

const state = vi.hoisted(() => ({ failSave: false }));
vi.mock("../src/core/storage", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    saveReceipt: async (r: unknown, e: string) => {
      if (state.failSave) throw new Error("disk full");
      return (actual.saveReceipt as (a: unknown, b: string) => Promise<void>)(r, e);
    },
  };
});
import { handleWeatherCheck, resetModelCacheForTests, resetWeatherSourcesForTests } from "../src/handlers/weatherCheck";
import { buildServer } from "../src/server";

const heca = readFileSync(join(__dirname, "fixtures/weather-check/metar-heca.json"), "utf8");
/** A model body in the shape the handler parses: Celsius, unixtime frame, one decimal. */
const modelBody = JSON.stringify({
  latitude: -12.05, longitude: -77.04, utc_offset_seconds: 0,
  current_units: { time: "unixtime", interval: "seconds", temperature_2m: "°C" },
  current: { time: 1796658300, interval: 900, temperature_2m: 15.8 },
});
const stations = JSON.stringify([{ icaoId: "HECA", lat: 30.133, lon: 31.405, siteType: ["METAR"] }]);

/** The one sentence every unmeasured answer serves, with its own reason. */
const unmeasured = (reason: string) =>
  `No value was measured: ${reason}. No result is claimed, and no receipt was written for this answer.`;

function serveStation(): void {
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    if (u.startsWith("https://geocoding-api.open-meteo.com/")) throw new Error("the geocoder must not be called for direct coordinates");
    if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(stations, { status: 200 });
    if (u.startsWith("https://aviationweather.gov/api/data/metar")) return new Response(heca, { status: 200 });
    throw new Error(`unexpected fetch ${u}`);
  });
}

describe("WEATHER_CHECK_TEMPERATURE: every unreadable question is answered, never refused", () => {
  it("no location at all", async () => {
    const out = await handleWeatherCheck({});
    expect(out).toMatchObject({
      measured: false, reason_code: "MISSING_LOCATION", verdict: "unverified", confidence: 0, receipt_stored: false,
      temperature_c: null, location: null, station_name: null, latitude: null, longitude: null, observed_at: null, resolved_place: null, station_distance_km: null,
    });
    expect(out.answer).toBe(unmeasured("no location was supplied, so no temperature was measured; send an ICAO station code, a place name or lat,lon"));
  });

  it("a whitespace-only location reads as no location", async () => {
    const out = await handleWeatherCheck({ location: "   " });
    expect(out.reason_code).toBe("MISSING_LOCATION");
    expect(out.answer).toBe(unmeasured("no location was supplied, so no temperature was measured; send an ICAO station code, a place name or lat,lon"));
  });

  it("coordinates outside the globe are answered, not refused", async () => {
    for (const location of ["91,0", "-90.5,0", "0,181", "0,-181"]) {
      const out = await handleWeatherCheck({ location });
      expect(out.reason_code).toBe("UNREADABLE_LOCATION");
      expect(out.measured).toBe(false);
      expect(out.temperature_c).toBeNull();
      expect(out.answer).toBe(unmeasured("the location could not be read as a station code, a place name or latitude,longitude, so no temperature was measured"));
    }
  });

  it("a place the geocoder does not know", async () => {
    vi.stubGlobal("fetch", async () => new Response('{"results":[]}', { status: 200 }));
    const out = await handleWeatherCheck({ location: "Zzznotaplace" });
    expect(out.reason_code).toBe("PLACE_NOT_FOUND");
    expect(out.answer).toBe(unmeasured("the geocoder returned no place for that location, so no temperature was measured; a place name with its country, or lat,lon, may resolve"));
  });

  it("a station code no station answers", async () => {
    vi.stubGlobal("fetch", async () => new Response("[]", { status: 200 }));
    const out = await handleWeatherCheck({ location: "ZZ1Q" });
    expect(out.reason_code).toBe("STATION_NOT_FOUND");
    expect(out.answer).toBe(unmeasured("no METAR for ZZ1Q; the station may not exist or may not report — no temperature is guessed"));
  });

  it("a station whose only observation is stale keeps the parser's own reason", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T05:00:00Z"));
    vi.stubGlobal("fetch", async () => new Response(heca, { status: 200 }));
    const out = await handleWeatherCheck({ location: "HECA" });
    expect(out.reason_code).toBe("NO_USABLE_OBSERVATION");
    expect(out.answer).toBe(unmeasured("HECA: unusable observation (station observation is stale or from the future)"));
  });

  it("a titlecase token that names both a station and a place answers as the place", async () => {
    // Ruling 2026-12-07: station-first is exact-uppercase only, so a titlecase token is a place name and is answered, not
    // refused as ambiguous. The station sharing the token is never the served value.
    resetWeatherSourcesForTests();
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    const limaStations = JSON.stringify([{ icaoId: "SPJC", siteType: ["METAR"], lat: -12.0464, lon: -77.0428, site: "Lima" }]);
    const limaGeo = JSON.stringify({ results: [{ name: "Lima", latitude: -12.0464, longitude: -77.0428, country: "Peru", admin1: "Lima Province", country_code: "PE" }] });
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://api.open-meteo.com/v1/forecast")) return new Response(modelBody, { status: 200 });
      if (u.includes("ids=SPJC")) return new Response("[]", { status: 200 });
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(limaStations, { status: 200 });
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) return new Response(limaGeo, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const out: any = await handleWeatherCheck({ location: "Lima" });
    expect(out.measured).not.toBe(false);
    expect(out.temperature_source).toBe("model");
    expect(out.temperature_c).toBe(15.8);
    expect(String(out.resolved_place)).toContain("Lima");
  });

  it("sources that cannot be read in the budget", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("test outage"); });
    const out = await handleWeatherCheck({ location: "HECA" });
    expect(out.reason_code).toBe("WEATHER_SOURCES_UNAVAILABLE");
    expect(out.answer).toBe(unmeasured("the weather sources could not be read within the time budget, so no temperature was measured"));
  });

  it("a measurement that cannot be evidenced is not claimed", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    state.failSave = true;
    serveStation();
    const out = await handleWeatherCheck({ location: "30.04,31.24" });
    expect(out.reason_code).toBe("RECEIPT_PERSIST_FAILED");
    expect(out.measured).toBe(false);
    expect(out.temperature_c).toBeNull();
    expect(out.answer).toBe(unmeasured("the observation could not be evidenced because the receipt could not be stored, so no result is claimed"));
  });

  it("an unexpected fault logs a closed label with no input and still answers", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hostile = { get location(): string { throw new TypeError("boom 4242424242424242"); } } as unknown as Record<string, string | undefined>;
    const out = await handleWeatherCheck(hostile);
    expect(out.reason_code).toBe("WEATHER_UNAVAILABLE");
    expect(out.answer).toBe(unmeasured("the temperature read could not be completed, so no temperature was measured"));
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.map((l) => JSON.parse(l))).toContainEqual({ event: "weather_check_internal_fault", code: "unexpected" });
    expect(lines.join("")).not.toMatch(/4242|boom/);
    warn.mockRestore();
  });
});

describe("WEATHER_CHECK_TEMPERATURE: coordinate spellings callers actually send", () => {
  it.each(["30.04,31.24", "30.04 31.24", "30.04;31.24", "(30.04, 31.24)", "[30.04; 31.24]", " 30.04 , 31.24 "])("%j reads as one coordinate pair", async (location) => {
    resetWeatherSourcesForTests();
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    serveStation();
    const out = await handleWeatherCheck({ location });
    expect(out.temperature_c).toBe(16);
    expect(String(out.resolved_place)).toContain("coordinates given directly");
  });

  it("a coordinate pair with no separator is a place name, not coordinates", async () => {
    // "27.345-97.225" has no separator, so it is not a pair; it must not be read as one.
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) return new Response('{"results":[]}', { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const out = await handleWeatherCheck({ location: "27.345-97.225" });
    expect(out.reason_code).toBe("PLACE_NOT_FOUND");
  });
});

describe("WEATHER_CHECK_TEMPERATURE over the wire", () => {
  it("GET /v1/weather-check answers 200 for a location shape it cannot read", async () => {
    const app = buildServer();
    try {
      const r = await app.inject({ url: "/v1/weather-check?location=" + encodeURIComponent("91,0") });
      expect(r.statusCode).toBe(200);
      const body = r.json() as { measured: boolean; reason_code: string; temperature_c: unknown; answer: string };
      expect(body.measured).toBe(false);
      expect(body.reason_code).toBe("UNREADABLE_LOCATION");
      expect(body.temperature_c).toBeNull();
      expect(body.answer).toBe(unmeasured("the location could not be read as a station code, a place name or latitude,longitude, so no temperature was measured"));
      const missing = await app.inject({ url: "/v1/weather-check" });
      expect(missing.statusCode).toBe(200);
      expect((missing.json() as { reason_code: string }).reason_code).toBe("MISSING_LOCATION");
    } finally {
      await app.close();
    }
  });
});
