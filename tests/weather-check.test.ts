import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/weather-check-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
import { handleWeatherCheck, resetWeatherSourcesForTests } from "../src/handlers/weatherCheck";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";
// Real aviationweather.gov METAR body for HECA, retrieved 2026-11-23.
const heca = readFileSync(join(__dirname, "fixtures/weather-check/metar-heca.json"), "utf8");
/** A model body in the shape the handler parses: Celsius, unixtime frame, one decimal. */
const modelBody = JSON.stringify({
  latitude: 30.08307, longitude: 31.238375, utc_offset_seconds: 0,
  current_units: { time: "unixtime", interval: "seconds", temperature_2m: "°C" },
  current: { time: 1796658300, interval: 900, temperature_2m: 15.8 },
});
function stub(body: string | "ERR" = heca): void {
  vi.stubGlobal("fetch", async () => {
    if (body === "ERR") throw new Error("test outage");
    return new Response(body, { status: 200 });
  });
}
describe("WEATHER_CHECK_TEMPERATURE", () => {
  it("requires a location; unknown place names refuse honestly", async () => {
    expect(await handleWeatherCheck({})).toMatchObject({ reason_code: "MISSING_LOCATION", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    // Geocoder finds nothing for the query: 422 PLACE_NOT_FOUND, never a guess.
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) return new Response('{"results":[]}', { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    expect(await handleWeatherCheck({ location: "Zzznotaplace" })).toMatchObject({ reason_code: "PLACE_NOT_FOUND", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
  });

  it("W1: a place name resolves through the geocoder to the nearest reporting station, disclosed", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    const geo = JSON.stringify({ results: [{ name: "Cairo", latitude: 30.0444, longitude: 31.2357, country: "Egypt", admin1: "Cairo", country_code: "EG" }] });
    const stations = JSON.stringify([
      { icaoId: "HECA", lat: 30.133, lon: 31.405, siteType: ["METAR", "TAF"] },
      { icaoId: "HEXX", lat: 30.5, lon: 31.9, siteType: ["TAF"] },
    ]);
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) return new Response(geo, { status: 200 });
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(stations, { status: 200 });
      if (u.startsWith("https://aviationweather.gov/api/data/metar")) return new Response(heca, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const result = await handleWeatherCheck({ location: "Cairo" });
    expect(result.temperature_c).toBe(16);
    expect(result.station_name).toBe("Cairo Intl, QH, EG");
    expect(String(result.resolved_place)).toContain("Cairo, Egypt");
    expect(typeof result.station_distance_km).toBe("number");
    const ans = String(result.answer);
    expect(ans).toContain("nearest reporting station is HECA");
    expect(ans).toContain("km away");
    expect(ans).toContain("never a forecast");
  });

  it("W1: a non-reporting nearest station falls back to the next by distance, named in the answer", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    const stations = JSON.stringify([
      { icaoId: "EGRB", lat: 51.5, lon: -0.1, siteType: ["METAR"] },
      { icaoId: "HECA", lat: 30.133, lon: 31.405, siteType: ["METAR"] },
    ]);
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(stations, { status: 200 });
      if (u.includes("ids=EGRB")) return new Response("[]", { status: 200 });
      if (u.includes("ids=HECA")) return new Response(heca, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const result = await handleWeatherCheck({ location: "51.5,-0.12" });
    expect(result.temperature_c).toBe(16);
    expect(result.station_name).toBe("Cairo Intl, QH, EG");
    expect(String(result.answer)).toContain("nearest reporting station is HECA");
  });

  it("W1: when no candidate station reports, the refusal names what was tried", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    const stations = JSON.stringify([
      { icaoId: "EGRB", lat: 51.5, lon: -0.1, siteType: ["METAR"] },
      { icaoId: "EGXX", lat: 51.6, lon: -0.2, siteType: ["METAR"] },
    ]);
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(stations, { status: 200 });
      if (u.startsWith("https://aviationweather.gov/api/data/metar")) return new Response("[]", { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    expect(await handleWeatherCheck({ location: "51.5,-0.12" })).toMatchObject({ reason_code: "NO_USABLE_OBSERVATION", measured: false, verdict: "unverified", confidence: 0, temperature_c: null, answer: expect.stringContaining("EGRB, EGXX") });
  });

  it("W1: direct lat,lon coordinates skip the geocoder and say so", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    const stations = JSON.stringify([{ icaoId: "HECA", lat: 30.133, lon: 31.405, siteType: ["METAR"] }]);
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) throw new Error("geocoder must not be called for direct coordinates");
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(stations, { status: 200 });
      if (u.startsWith("https://aviationweather.gov/api/data/metar")) return new Response(heca, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const result = await handleWeatherCheck({ location: "30.04,31.24" });
    expect(result.temperature_c).toBe(16);
    expect(String(result.resolved_place)).toContain("coordinates given directly");
    expect(await handleWeatherCheck({ location: "91,0" })).toMatchObject({ reason_code: "UNREADABLE_LOCATION", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
  });
  it("serves the measured station temperature with identity and freshness", async () => {
    // Freeze within the fixture's 90-minute freshness window (obs 23:30Z).
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    stub();
    // Ruling 2026-12-07: station-first is exact-uppercase only, so a bare "heca" is a place name now. The station answer is
    // proven through the explicit station form, which still forces it.
    const result = await handleWeatherCheck({ location: "icao:HECA" });
    expect(result.temperature_c).toBe(16);
    expect(result.station_name).toBe("Cairo Intl, QH, EG");
    const ans = String(result.answer);
    expect(ans).toContain("measured METAR");
    expect(ans).toContain("never a forecast");
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; intent: string };
    expect(receipt.intent).toBe("WEATHER_CHECK_TEMPERATURE");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
  });
  it("an unknown station is an honest 422, an outage a 502", async () => {
    stub("[]");
    // W1b: a purely alphabetic 4-letter token with no station falls
    // through to the geocoder; an alphanumeric code stays station-only.
    expect(await handleWeatherCheck({ location: "ZZ1Q" })).toMatchObject({ reason_code: "STATION_NOT_FOUND", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    expect(await handleWeatherCheck({ location: "ZZZQ" })).toMatchObject({ reason_code: "PLACE_NOT_FOUND", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
    vi.unstubAllGlobals();
    stub("ERR");
    expect(await handleWeatherCheck({ location: "HECA" })).toMatchObject({ reason_code: "WEATHER_SOURCES_UNAVAILABLE", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
  });
  it("a stale observation is refused, not served", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T05:00:00Z")); // > 90 min after 23:30Z obs
    stub();
    expect(await handleWeatherCheck({ location: "HECA" })).toMatchObject({ reason_code: "NO_USABLE_OBSERVATION", measured: false, verdict: "unverified", confidence: 0, temperature_c: null });
  });
  it("GET /v1/weather-check is wired", async () => {
    const app = buildServer();
    expect(app.hasRoute({ method: "GET", url: "/v1/weather-check" })).toBe(true);
    await app.close();
  });
});

describe("W1b", () => {
  const stations = JSON.stringify([
    { icaoId: "HECA", lat: 30.133, lon: 31.405, siteType: ["METAR"] },
  ]);
  const romeGeo = JSON.stringify({ results: [{ name: "Rome", latitude: 41.8919, longitude: 12.5113, country: "Italy", admin1: "Lazio", country_code: "IT" }] });

  it("(a) a Titlecase 4-letter place name is answered as a place and never claims a station was queried", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("ids=ROME")) return new Response("[]", { status: 200 });
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) return new Response(romeGeo, { status: 200 });
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(stations, { status: 200 });
      if (u.includes("ids=HECA")) return new Response(heca, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const result = await handleWeatherCheck({ location: "Rome" });
    expect(result.temperature_c).toBe(16);
    expect(String(result.resolved_place)).toContain("Rome, Lazio, Italy");
    // ROME was never queried on the place-first path, so the answer must not claim it was tried and found silent.
    expect(String(result.answer)).not.toContain("No reporting station");
    expect(String(result.answer)).toContain("nearest reporting station is HECA");
  });

  it("(a) a real ICAO station still answers on the direct path", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("ids=HECA")) return new Response(heca, { status: 200 });
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) return new Response('{"results":[]}', { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const result = await handleWeatherCheck({ location: "HECA" });
    expect(result.temperature_c).toBe(16);
    expect(result.resolved_place).toBeUndefined();
    expect(String(result.answer)).not.toContain("No reporting station");
  });

  it("(b) the stationinfo bbox body hash is committed in the receipt evidence", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) return new Response(romeGeo, { status: 200 });
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(stations, { status: 200 });
      if (u.includes("ids=HECA")) return new Response(heca, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const result = await handleWeatherCheck({ location: "Rome, Italy" });
    const rc = result.receipt as { receipt_id: string };
    const ev = await getReceiptEvidence(rc.receipt_id);
    expect(ev.found).toBe(true);
    const parsed = JSON.parse(ev.evidence!) as { resolved: { station_directory: { url: string; sha256: string }[] } };
    expect(Array.isArray(parsed.resolved.station_directory)).toBe(true);
    expect(parsed.resolved.station_directory[0].sha256).toBe(sha256Hex(Buffer.from(stations, "utf8")));
    expect(parsed.resolved.station_directory[0].url).toContain("stationinfo?bbox=");
  });

  it("(c) the ICAO-path refusal keeps the parser's reason string", async () => {
    // Fixture observation is from 2026-11-23 00:00; five hours later it is stale.
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T05:00:00Z"));
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("ids=HECA")) return new Response(heca, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const e: any = await handleWeatherCheck({ location: "HECA" });
    expect(e.reason_code).toBe("NO_USABLE_OBSERVATION");
    expect(e.measured).toBe(false);
    expect(String(e.answer)).toContain("unusable observation (");
    expect(String(e.answer).length).toBeGreaterThan("HECA: unusable observation ()".length);
  });
});

describe("W1c dual-match ambiguity", () => {
  const limaGeo = JSON.stringify({ results: [{ name: "Lima", latitude: -12.0464, longitude: -77.0428, country: "Peru", admin1: "Lima Province", country_code: "PE" }] });
  // Real-shaped METAR body for station LIMA (Torino/Aeritalia), same schema as the HECA fixture.
  const limaMetar = heca.replace(/HECA/g, "LIMA").replace("Cairo Intl, QH, EG", "Torino/Aeritalia Arpt, TO, IT");

  it("a titlecase token that also names a station answers as the place, and never serves the station value", async () => {
    // Ruling 2026-12-07 replaced the dual-match refusal: station-first is exact-uppercase only, so "Lima" is a place name
    // and takes the model path. A station sharing the token is at most a disclosed cross-check.
    resetWeatherSourcesForTests();
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    let modelCalls = 0;
    const limaStations = JSON.stringify([{ icaoId: "SPJC", siteType: ["METAR"], lat: -12.0464, lon: -77.0428, site: "Lima" }]);
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://api.open-meteo.com/v1/forecast")) { modelCalls += 1; return new Response(modelBody, { status: 200 }); }
      if (u.includes("ids=LIMA")) return new Response(limaMetar, { status: 200 });
      if (u.includes("ids=SPJC")) return new Response("[]", { status: 200 });
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(limaStations, { status: 200 });
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) return new Response(limaGeo, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const out: any = await handleWeatherCheck({ location: "Lima" });
    expect(modelCalls).toBe(1);
    expect(out.temperature_source).toBe("model");
    expect(out.temperature_c).toBe(15.8);
    expect(String(out.resolved_place)).toContain("Lima");
    // Any station on the spot may be disclosed beside the value, but never as the served reading.
    if (out.station) expect(out.station_temperature_c).toBe(16);
  });

  it("the icao: prefix forces the station reading", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("ids=LIMA")) return new Response(limaMetar, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const result = await handleWeatherCheck({ location: "icao:LIMA" });
    expect(result.location).toBe("LIMA");
    expect(result.station_name).toBe("Torino/Aeritalia Arpt, TO, IT");
    expect(result.resolved_place).toBeUndefined();
  });

  it("a station match with no geocoder hit serves the station (HECA-style)", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("ids=LIMA")) return new Response(limaMetar, { status: 200 });
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) return new Response('{"results":[]}', { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const result = await handleWeatherCheck({ location: "LIMA" });
    expect(result.location).toBe("LIMA");
    expect(result.resolved_place).toBeUndefined();
  });
});

describe("W1b/c case rule", () => {
  it("an exactly-uppercase token serves its station even when a geocoder hit exists (KJFK)", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    const kjfkMetar = heca.replace(/HECA/g, "KJFK").replace("Cairo Intl, QH, EG", "John F Kennedy Intl, NY, US");
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("ids=KJFK")) return new Response(kjfkMetar, { status: 200 });
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) {
        return new Response(JSON.stringify({ results: [{ name: "Kjfk", latitude: 10, longitude: 10, country: "Somewhere" }] }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${u}`);
    });
    const result = await handleWeatherCheck({ location: "KJFK" });
    expect(result.location).toBe("KJFK");
    expect(result.station_name).toBe("John F Kennedy Intl, NY, US");
    expect(result.resolved_place).toBeUndefined();
  });

  it("an exactly-uppercase token with no station falls through to the geocoder (ROME)", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    const stations = JSON.stringify([{ icaoId: "HECA", lat: 30.133, lon: 31.405, siteType: ["METAR"] }]);
    const romeGeo = JSON.stringify({ results: [{ name: "Rome", latitude: 41.8919, longitude: 12.5113, country: "Italy", admin1: "Lazio", country_code: "IT" }] });
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("ids=ROME")) return new Response("[]", { status: 200 });
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) return new Response(romeGeo, { status: 200 });
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(stations, { status: 200 });
      if (u.includes("ids=HECA")) return new Response(heca, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const result = await handleWeatherCheck({ location: "ROME" });
    expect(String(result.resolved_place)).toContain("Rome, Lazio, Italy");
    expect(String(result.answer)).toContain("No reporting station ROME");
  });

  it("a Titlecase token takes the model path even when a reporting station sits on the same spot", async () => {
    // Ruling 2026-12-07: a Titlecase four-letter token is a place name, so the station is never the served value, only the
    // disclosed cross-check. Before this, "Heca" within 5 km of HECA served the whole-degree station reading.
    resetWeatherSourcesForTests();
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    const stations = JSON.stringify([{ icaoId: "HECA", lat: 30.133, lon: 31.405, siteType: ["METAR"] }]);
    let modelCalls = 0;
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://api.open-meteo.com/v1/forecast")) { modelCalls += 1; return new Response(modelBody, { status: 200 }); }
      if (u.includes("ids=HECA")) return new Response(heca, { status: 200 });
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(stations, { status: 200 });
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) {
        return new Response(JSON.stringify({ results: [{ name: "Heca", latitude: 30.1335, longitude: 31.4055, country: "Egypt" }] }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${u}`);
    });
    const result: any = await handleWeatherCheck({ location: "Heca" });
    expect(modelCalls).toBe(1);
    expect(result.temperature_source).toBe("model");
    expect(result.temperature_c).toBe(15.8);
    expect(result.station).toBe("HECA");
    expect(result.station_temperature_c).toBe(16);
  });
});

describe("required weather source budget", () => {
  it.each(["fetch", "body"])("%s ignores abort: refuses by 9s with no duplicate request; one settlement frees the host", async (mode) => {
    const { resetWeatherSourcesForTests } = await import("../src/handlers/weatherCheck");
    resetWeatherSourcesForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    let calls = 0;
    const releases: (() => void)[] = [];
    vi.stubGlobal("fetch", async () => {
      calls++;
      if (mode === "fetch") return new Promise<Response>((r) => releases.push(() => r(new Response(heca))));
      return new Response(new ReadableStream({ start(c) { releases.push(() => { c.enqueue(new TextEncoder().encode(heca)); c.close(); }); } }));
    });
    try {
      let settled = false;
      const pending = Promise.all(Array.from({ length: 4 }, () => handleWeatherCheck({ location: "HECA" }))).then((x) => { settled = true; return x; });
      await vi.advanceTimersByTimeAsync(8999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      // Four concurrent calls do more than four reads on this host, so some are refused by the per-host cap in
      // milliseconds and the rest run into the deadline. Until 2026-12-15 both carried the SAME sentence - "could not
      // be read within the time budget" - so this assertion passed while a refusal that took no time at all claimed a
      // nine-second budget. Both outcomes are now honest and distinct, and this test asserts the one thing it is about:
      // nothing was measured, and the reason is one of the two source failures.
      for (const r of await pending) {
        expect(r).toMatchObject({ measured: false, temperature_c: null });
        expect(["WEATHER_SOURCES_UNAVAILABLE", "WEATHER_SOURCES_BUSY"]).toContain(r.reason_code);
      }
      expect(calls).toBe(4);
      // The four hung reads still hold the host, so a fifth call refuses without opening a request - and it refuses on
      // CAPACITY, which is what it is, not on time.
      expect(await handleWeatherCheck({ location: "HECA" })).toMatchObject({ reason_code: "WEATHER_SOURCES_BUSY", measured: false });
      expect(calls).toBe(4);
      releases.shift()!();
      await vi.advanceTimersByTimeAsync(1);
      vi.stubGlobal("fetch", async () => { calls++; return new Response(heca); });
      expect((await handleWeatherCheck({ location: "HECA" })).temperature_c).toBe(16);
      expect(calls).toBe(5);
      for (const r of releases) r();
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      resetWeatherSourcesForTests();
    }
  });

  it("a slow geocode leaves only the remaining budget for the station directory", async () => {
    const { resetWeatherSourcesForTests } = await import("../src/handlers/weatherCheck");
    resetWeatherSourcesForTests();
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async (u: unknown) => {
      if (String(u).includes("geocoding-api")) {
        await new Promise((r) => setTimeout(r, 8000));
        return new Response(JSON.stringify({ results: [{ name: "Cairo", latitude: 30, longitude: 31, country: "Egypt", country_code: "EG" }] }));
      }
      return new Promise<Response>(() => {});
    });
    try {
      const pending = handleWeatherCheck({ location: "Cairo" }).then((v) => v, (e) => e);
      await vi.advanceTimersByTimeAsync(8000);
      await vi.advanceTimersByTimeAsync(1000);
      const out: any = await pending;
      expect(out).toMatchObject({ reason_code: "WEATHER_SOURCES_UNAVAILABLE", measured: false, temperature_c: null });
      expect(String(out.answer)).toContain("the weather sources could not be read within the time budget");
    } finally {
      resetWeatherSourcesForTests();
    }
  });

  it("an oversized source body is refused and the redirect policy stays fail-closed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    let policy: unknown;
    vi.stubGlobal("fetch", async (_u: unknown, o: any) => {
      policy = o.redirect;
      return new Response(" ".repeat(2097153) + heca);
    });
    const out = await handleWeatherCheck({ location: "HECA" });
    expect(out).toMatchObject({ reason_code: "WEATHER_SOURCES_UNAVAILABLE", measured: false, temperature_c: null });
    expect(policy).toBe("error");
  });

  it("healthy overlapping station reads both preserve the real captured temperature", async () => {
    const { resetWeatherSourcesForTests } = await import("../src/handlers/weatherCheck");
    resetWeatherSourcesForTests();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    const releases: ((r: Response) => void)[] = [];
    vi.stubGlobal("fetch", () => new Promise<Response>((r) => releases.push(r)));
    try {
      const a = handleWeatherCheck({ location: "HECA" });
      const b = handleWeatherCheck({ location: "HECA" });
      await vi.advanceTimersByTimeAsync(0);
      expect(releases.length).toBe(2);
      for (const r of releases) r(new Response(heca));
      expect((await a).temperature_c).toBe(16);
      expect((await b).temperature_c).toBe(16);
    } finally {
      resetWeatherSourcesForTests();
    }
  });
});

describe("rulings 2026-12-07", () => {
  it("station_distance_km carries the reporting station's own distance, not the silent nearest one", async () => {
    // The nearest METAR-flagged directory entry sits on the queried point but does not report; the station that answers
    // is ~2773 km away. Before the assignment moved above the model return, the model answer disclosed 0 km.
    resetWeatherSourcesForTests();
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    let modelCalls = 0;
    const directory = JSON.stringify([
      { icaoId: "NONE", siteType: ["METAR"], lat: 30.133, lon: 31.405 },
      { icaoId: "HECA", siteType: ["METAR"], lat: 55.073, lon: 31.405 },
    ]);
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://api.open-meteo.com/v1/forecast")) { modelCalls += 1; return new Response(modelBody, { status: 200 }); }
      if (u.includes("ids=NONE")) return new Response("[]", { status: 200 });
      if (u.includes("ids=HECA")) return new Response(heca, { status: 200 });
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(directory, { status: 200 });
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) {
        return new Response(JSON.stringify({ results: [{ name: "Cairo", latitude: 30.133, longitude: 31.405, country: "Egypt", country_code: "EG" }] }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${u}`);
    });
    const out: any = await handleWeatherCheck({ location: "Cairo" });
    expect(modelCalls).toBe(1);
    expect(out.temperature_source).toBe("model");
    expect(out.station).toBe("HECA");
    // 24.94 degrees of latitude at R=6371 is 2773.2 km.
    expect(out.station_distance_km).not.toBe(0);
    expect(out.station_distance_km).toBeCloseTo(2773.2, 0);
  });

  it("titlecase Oslo with a reporting station inside 5 km serves the model value, modelCalls 1", async () => {
    // A Titlecase four-letter token is a place name. The station on the spot is disclosed beside the model value and is
    // never the served reading, so the whole-degree station value cannot win.
    resetWeatherSourcesForTests();
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    let modelCalls = 0;
    const engm = heca.replace(/HECA/g, "ENGM").replace("Cairo Intl, QH, EG", "Oslo/Gardermoen, OS, NO");
    const directory = JSON.stringify([{ icaoId: "ENGM", siteType: ["METAR"], lat: 59.92, lon: 10.76 }]);
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://api.open-meteo.com/v1/forecast")) { modelCalls += 1; return new Response(modelBody, { status: 200 }); }
      if (u.includes("ids=ENGM")) return new Response(engm, { status: 200 });
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(directory, { status: 200 });
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) {
        return new Response(JSON.stringify({ results: [{ name: "Oslo", latitude: 59.9139, longitude: 10.7522, country: "Norway", country_code: "NO" }] }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${u}`);
    });
    const out: any = await handleWeatherCheck({ location: "Oslo" });
    expect(modelCalls).toBe(1);
    expect(out.temperature_source).toBe("model");
    expect(out.temperature_c).toBe(15.8);
    expect(out.station).toBe("ENGM");
    expect(out.station_distance_km).toBeLessThan(5);
    expect(String(out.resolved_place)).toContain("Oslo");
  });

  it("a model read the remaining budget cannot finish is skipped, and the station path answers with its sentence", async () => {
    // 8s of the 9s source budget goes to the METAR read, leaving 1000 ms: under the 1200 ms floor the model is not
    // started, so the station value is served with its own measured-observation sentence.
    resetWeatherSourcesForTests();
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    let modelCalls = 0;
    const directory = JSON.stringify([{ icaoId: "HECA", siteType: ["METAR"], lat: 30.133, lon: 31.405 }]);
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://api.open-meteo.com/v1/forecast")) { modelCalls += 1; return new Response(modelBody, { status: 200 }); }
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(directory, { status: 200 });
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) {
        return new Response(JSON.stringify({ results: [{ name: "Cairo", latitude: 30.133, longitude: 31.405, country: "Egypt", country_code: "EG" }] }), { status: 200 });
      }
      if (u.includes("ids=HECA")) { await new Promise((r) => setTimeout(r, 8000)); return new Response(heca, { status: 200 }); }
      throw new Error(`unexpected fetch ${u}`);
    });
    try {
      const pending = handleWeatherCheck({ location: "Cairo" }).then((v) => v, (e) => e);
      await vi.advanceTimersByTimeAsync(8000);
      const out: any = await pending;
      expect(modelCalls).toBe(0);
      expect(out.temperature_source).toBeUndefined();
      expect(out.station_name).toBe("Cairo Intl, QH, EG");
      expect(String(out.answer)).toContain("Measured temperature");
      expect(String(out.answer)).not.toContain("Model temperature");
    } finally { resetWeatherSourcesForTests(); }
  });
});

describe("place-first honesty 2026-12-07", () => {
  it("a Titlecase four-letter key with the model down never claims a station was queried and found silent", async () => {
    // Oslo is a place name: the place branch geocodes it and asks ENGM. OSLO is never queried, so neither the answer
    // nor the receipt evidence may say a station was tried and found silent.
    resetWeatherSourcesForTests();
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
    const engm = heca.replace(/HECA/g, "ENGM").replace("Cairo Intl, QH, EG", "Oslo/Gardermoen, OS, NO");
    const directory = JSON.stringify([{ icaoId: "ENGM", siteType: ["METAR"], lat: 59.92, lon: 10.76 }]);
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.startsWith("https://api.open-meteo.com/v1/forecast")) return new Response("model down", { status: 500 });
      if (u.includes("ids=OSLO")) throw new Error("OSLO must not be queried on the place-first path");
      if (u.includes("ids=ENGM")) return new Response(engm, { status: 200 });
      if (u.startsWith("https://aviationweather.gov/api/data/stationinfo")) return new Response(directory, { status: 200 });
      if (u.startsWith("https://geocoding-api.open-meteo.com/")) {
        return new Response(JSON.stringify({ results: [{ name: "Oslo", latitude: 59.9139, longitude: 10.7522, country: "Norway", country_code: "NO" }] }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${u}`);
    });
    const out: any = await handleWeatherCheck({ location: "Oslo" });
    expect(out.station_name).toBe("Oslo/Gardermoen, OS, NO");
    expect(String(out.answer)).not.toContain("No reporting station");
    expect(String(out.answer)).toContain("nearest reporting station is ENGM");
    const rc = out.receipt as { receipt_id: string };
    const ev = await getReceiptEvidence(rc.receipt_id);
    const parsed = JSON.parse(String(ev.evidence)) as { icao_fallthrough: string };
    expect(parsed.icao_fallthrough).toBe("not used");
  });

  it("a four-letter key that binds no place names the icao: form that would have worked", async () => {
    for (const key of ["heca", "Heca"]) {
      resetWeatherSourcesForTests();
      vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-23T00:00:00Z"));
      vi.stubGlobal("fetch", async (url: unknown) => {
        const u = String(url);
        if (u.startsWith("https://geocoding-api.open-meteo.com/")) return new Response('{"results":[]}', { status: 200 });
        throw new Error(`unexpected fetch ${u}`);
      });
      const out: any = await handleWeatherCheck({ location: key });
      expect(out.reason_code).toBe("PLACE_NOT_FOUND");
      expect(out.measured).toBe(false);
      expect(String(out.answer)).toContain('"icao:HECA"');
    }
  });
});
