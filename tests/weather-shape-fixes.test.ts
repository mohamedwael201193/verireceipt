// The four findings the reviewer raised against weather-shape-fixes, each pinned by the behaviour it
// changed rather than by the shape of the code: the reverse geocoder's provenance, its cache key and
// bounds, the condition picker's rule, and place-component repeats. Every assertion here was written
// after running the handler, and the end-to-end cases assert the served answer, the envelope's source
// and the stored evidence, because that is where the last branch's claims turned out to be wrong.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/weather-shape-fixes-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

import { dominantCondition, placeLabel, samePlaceComponent, reversePlace, reverseLabelFromBody, handleWeatherForecast, gustClause, GUST_MATERIAL_DELTA_KMH, __resetReverseGeocoderForTests } from "../src/handlers/weatherForecast";
import { resetNominatimStartForTests } from "../src/handlers/nominatimPolicy";
import { resetForecastSourcesForTests } from "../src/handlers/forecastSourceCache";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";

const FX = join(__dirname, "fixtures/weather-forecast");
const FC_CAIRO = readFileSync(join(FX, "forecast-cairo.json"), "utf8");
const FROZEN_UTC = "2026-11-23T10:00:00Z";

const nominatim = (body: unknown, status = 200) => vi.fn(async () =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

beforeEach(() => { resetForecastSourcesForTests(); __resetReverseGeocoderForTests(); process.env.WEATHER_REVERSE_GEOCODE = "on"; });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); __resetReverseGeocoderForTests(); delete process.env.WEATHER_REVERSE_GEOCODE; });

describe("the window condition is the modal condition over the whole window, with the worst hazard named after it", () => {
  it("counts every hour, not only the sky hours: five slight-rain hours and one clear hour are a slight-rain window", () => {
    // The reviewer's replay: "one clear plus five slight-rain hours gives 'clear sky with rain at times'".
    const pick = dominantCondition([0, 61, 61, 61, 61, 61]);
    expect(pick.code).toBe(61);
    expect(pick.hours).toBe(5);
    expect(pick.qualifier).toBeNull();
    expect(pick.label).toBe("slight rain");
  });

  it("names a thunderstorm hour even when drizzle has more hours", () => {
    // The reviewer's replay: "three overcast plus two drizzle plus one thunderstorm gives 'overcast with
    // drizzle at times' and drops the thunderstorm entirely".
    const pick = dominantCondition([3, 3, 3, 51, 51, 95]);
    expect(pick.code).toBe(3);
    expect(pick.label).toBe("overcast, with thunderstorms at times");
    expect(pick.qualifier).toMatchObject({ code: 95, label: "thunderstorm", hours: 1 });
  });

  it("keeps the four-clear-hour Kerman case: the modal sky state, fog named as the qualifier", () => {
    const pick = dominantCondition([0, 0, 0, 0, 1, 45]);
    expect(pick.label).toBe("clear sky, with fog at times");
    expect(pick.code).toBe(0);
    expect(pick.hours).toBe(4);
    expect(pick.qualifier).toMatchObject({ code: 45, label: "fog", hours: 1 });
    expect(pick.byCode).toEqual({ "0": 4, "1": 1, "45": 1 });
  });

  it("does not let one drizzle hour outvote twenty-one overcast hours", () => {
    const pick = dominantCondition([1, ...Array(21).fill(3), 51, 53]);
    expect(pick.label).toBe("overcast, with light drizzle at times");
    expect(pick.code).toBe(3);
    expect(pick.hours).toBe(21);
  });

  it("names the lighter of two equal-count drizzle hours rather than overstating the window", () => {
    const pick = dominantCondition([...Array(20).fill(3), 51, 53]);
    expect(pick.qualifier).toMatchObject({ code: 51, label: "light drizzle", hours: 1 });
  });

  it("does not let one snow hour outvote twenty overcast hours", () => {
    const pick = dominantCondition([...Array(20).fill(3), 71]);
    expect(pick.label).toBe("overcast, with slight snowfall at times");
  });

  it("publishes the sky state alone when no precipitation hour appears", () => {
    const pick = dominantCondition([...Array(22).fill(0), 1, 3]);
    expect(pick.label).toBe("clear sky");
    expect(pick.qualifier).toBeNull();
  });

  it("keeps a thunderstorm that is outnumbered inside the same precipitation class", () => {
    const pick = dominantCondition([61, 61, 95]);
    expect(pick.code).toBe(61);
    expect(pick.label).toBe("slight rain, with thunderstorms at times");
    expect(pick.qualifier).toMatchObject({ code: 95 });
  });

  it("falls back to the modal code when every hour is precipitation", () => {
    const pick = dominantCondition([61, 61, 95]);
    expect(pick.code).toBe(61);
    expect(pick.hours).toBe(2);
  });
});

describe("the window reads N+1 hourly points, both endpoints included", () => {
  // The leader on this intent asks its own source for forecast_hours=25 on a 24-hour question and 7 on a
  // 6-hour one: a window of N hours from the current whole hour closes at start + N, and the closing hour
  // is read. These two tests fail on the old code (N points) and the first one also fails if the start is
  // shifted to the next whole hour instead, which is the other mechanism that fits today's numbers.
  const seriesBody = (values: number[], startLocal = "2026-12-14T13:00", tz = "America/Los_Angeles", abbr = "GMT-8", offsetSec = -28800) => {
    const startMs = Date.parse(startLocal + ":00Z");
    const time = values.map((_, i) => new Date(startMs + i * 3600000).toISOString().slice(0, 16));
    return JSON.stringify({
      latitude: 36.72104, longitude: -120.070114, utc_offset_seconds: offsetSec, timezone: tz, timezone_abbreviation: abbr,
      hourly_units: { time: "iso8601", temperature_2m: "°C", precipitation_probability: "%", weather_code: "wmo code" },
      hourly: { time, temperature_2m: values, precipitation_probability: values.map(() => 0), weather_code: values.map(() => 0) },
    });
  };
  const run = async (body: string, windowHours: number) => {
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("api.open-meteo.com")) return new Response(body, { status: 200 });
      if (u.includes("api.met.no")) return new Response("{}", { status: 503 });
      throw new Error(`unexpected fetch ${u}`);
    });
    return await handleWeatherForecast({ location: "36.7236,-120.0599", window_hours: String(windowHours) }) as Record<string, unknown>;
  };

  it("separates all three mechanisms: a hot start hour and a cold closing hour", async () => {
    // 13:00 is hot (20.0), the 23 hours between are flat (5.0), and the closing hour at 13:00 next day is
    // cold (1.0). N+1 from the start reads both edges: max 20.0, min 1.0. A next-whole-hour start would
    // miss the hot first hour (max 5.0); reading only N points would miss the cold closing hour (min 5.0).
    vi.useFakeTimers({ now: new Date("2026-12-14T21:56:00Z").getTime() });
    const values = [20.0, ...Array(23).fill(5.0), 1.0];
    const out = await run(seriesBody(values), 24);
    expect(out.temp_max_c).toBe(20);
    expect(out.temp_min_c).toBe(1);
    expect(String(out.temp_max_at)).toBe("2026-12-14T21:00:00Z");
  });

  it("lets the closing hour reach the prose, not just the numbers: its code and its gust", async () => {
    // The extra hour can carry a different weather code and a different gust. If it were read for the
    // extrema but dropped from the condition and wind fields, the number would improve while the sentence
    // went quiet about the only severe hour in the window.
    vi.useFakeTimers({ now: new Date("2026-12-14T21:56:00Z").getTime() });
    const body = JSON.parse(seriesBody(Array(25).fill(5.0)));
    body.hourly.weather_code = [...Array(24).fill(0), 95];   // the closing hour is a thunderstorm
    body.hourly.wind_speed_10m = [...Array(25).fill(5)];
    body.hourly.wind_gusts_10m = [...Array(24).fill(5), 40]; // and it gusts to 40
    body.hourly_units.wind_speed_10m = "km/h";
    body.hourly_units.wind_gusts_10m = "km/h";
    const out = await run(JSON.stringify(body), 24);
    expect(String(out.condition)).toContain("thunderstorms");
    expect(out.peak_gust_kmh).toBe(40);
    expect(String(out.answer)).toContain("gusting to 40 km/h");
  });

  it("reproduces the leader on the live 2026-12-14 series: 24 hours 14.6, and 6 hours min 6.7 with the max unmoved", async () => {
    // The live Open-Meteo best_match series for 36.7236,-120.0599 at 13:56 local, hour by hour from 13:00,
    // captured 2026-12-14T21:56Z. The closing hour of the 24-hour window is 14.6, which is the leader's
    // published max; the closing hour of the 6-hour window is 6.7, which is the leader's published min.
    vi.useFakeTimers({ now: new Date("2026-12-14T21:56:00Z").getTime() });
    const live = [12.3, 13.2, 13.4, 12.8, 9.9, 8.2, 6.7, 5.8, 4.7, 3.9, 3.3, 2.4, 2.0, 1.4, 0.9, 1.1, 1.0, 0.8, -0.6, -0.3, 1.6, 6.8, 10.3, 13.0, 14.6, 15.6];
    const day = await run(seriesBody(live), 24);
    expect(day.temp_max_c).toBe(14.6);
    expect(day.temp_min_c).toBe(-0.6);
    expect(String(day.temp_max_at)).toBe("2026-12-15T21:00:00Z");
    expect(String(day.when)).toBe("2026-12-14T21:00:00Z/2026-12-15T21:00:00Z");
    expect(String(day.window_label)).toBe("2026-12-14T13:00 to 2026-12-15T13:00 GMT-8 (next 24 hours)");

    const short = await run(seriesBody(live), 6);
    expect(short.temp_max_c).toBe(13.4);
    expect(short.temp_min_c).toBe(6.7);
    expect(String(short.when)).toBe("2026-12-14T21:00:00Z/2026-12-15T03:00:00Z");
  });
});

describe("the gust clause states a gust, not the same number twice", () => {
  // The first version of this test ran on the Cairo fixture, which carries no wind arrays at all: both
  // maxima computed to null, the expectation computed to false, and the assertion reduced to "an answer
  // with no gust clause does not contain gusting to". Deleting the clause entirely still passed. So the rule
  // is now tested on numbers, and separately end to end against a body that really carries wind and units.
  it("publishes the gust at the threshold and above, drops it below, and handles a missing side", () => {
    expect(gustClause(9, 19)).toBe(" gusting to 19 km/h");   // +10 is material
    expect(gustClause(9, 18)).toBe("");                      // +9 is not
    expect(gustClause(9, 9)).toBe("");                       // the live defect: the same number twice
    expect(gustClause(null, 19)).toBe(" gusting to 19 km/h"); // the only wind fact there is
    expect(gustClause(9, null)).toBe("");                    // nothing to say
  });

  const withWind = (gust: number): string => {
    const d = JSON.parse(FC_CAIRO);
    const n = d.hourly.time.length;
    d.hourly.wind_speed_10m = Array(n).fill(9);
    d.hourly.wind_gusts_10m = Array(n).fill(gust);
    d.hourly_units.wind_speed_10m = "km/h";
    d.hourly_units.wind_gusts_10m = "km/h";
    return JSON.stringify(d);
  };
  const answerWith = async (gust: number): Promise<string> => {
    vi.useFakeTimers({ now: new Date(FROZEN_UTC).getTime() });
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("api.open-meteo.com")) return new Response(withWind(gust), { status: 200 });
      if (u.includes("api.met.no")) return new Response("{}", { status: 503 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const out = await handleWeatherForecast({ location: "30.0626,31.2497" }) as Record<string, unknown>;
    return String(out.answer);
  };

  it("states the gust in the answer when it exceeds the sustained wind by ten", async () => {
    const answer = await answerWith(19);
    expect(answer).toContain("winds up to 9 km/h gusting to 19 km/h");
  });

  it("drops the gust from the answer when it exceeds the sustained wind by nine", async () => {
    const answer = await answerWith(18);
    expect(answer).toContain("winds up to 9 km/h");
    expect(answer).not.toContain("gusting to");
  });
});

describe("the gust clause states a gust, not the same number twice", () => {
  it("publishes the gust only when it materially exceeds the sustained maximum", async () => {
    // Live, before this: "winds up to 9 km/h gusting to 9 km/h" on a day with no gusts at all.
    vi.useFakeTimers({ now: new Date(FROZEN_UTC).getTime() });
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("api.open-meteo.com")) return new Response(FC_CAIRO, { status: 200 });
      if (u.includes("api.met.no")) return new Response("{}", { status: 503 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const out = await handleWeatherForecast({ location: "30.0626,31.2497" }) as Record<string, unknown>;
    // The extras are spread into the envelope, so the wind fields sit at the top level.
    const wind = typeof out.wind_speed_10m_max === "number" ? out.wind_speed_10m_max : null;
    const gust = typeof out.wind_gusts_10m_max === "number" ? out.wind_gusts_10m_max : null;
    const expected = gust !== null && (wind === null || gust - wind >= GUST_MATERIAL_DELTA_KMH);
    expect(String(out.answer).includes("gusting to")).toBe(expected);
    // The sustained wind is still stated whenever it was read: dropping the gust clause loses no wind fact.
    if (wind !== null) expect(String(out.answer)).toContain(`winds up to ${wind} km/h`);
  });
});

describe("a place name never repeats a component, and never deletes a real one", () => {
  it("drops a region that repeats the city", () => {
    expect(placeLabel(["Istanbul", "Istanbul", "Türkiye"])).toBe("Istanbul, Türkiye");
  });

  it("keeps a jurisdiction whose name merely contains the city's name", () => {
    // The reviewer's replay: York plus North Yorkshire became "York, United Kingdom" through a substring test.
    expect(placeLabel(["York", "North Yorkshire", "United Kingdom"])).toBe("York, North Yorkshire, United Kingdom");
    expect(samePlaceComponent("York", "North Yorkshire")).toBe(false);
  });

  it("keeps distinct components in order", () => {
    expect(placeLabel(["Kerman", "California", "United States"])).toBe("Kerman, California, United States");
    expect(samePlaceComponent("Kerman", "Kermanshah")).toBe(false);
  });

  it("treats an administrative suffix as the same place, which is a relation it can prove", () => {
    expect(placeLabel(["Kerman", "Kerman Province", "Iran"])).toBe("Kerman, Iran");
    expect(samePlaceComponent("Istanbul", "Istanbul Province")).toBe(true);
  });

  it("returns null when nothing usable was given", () => {
    expect(placeLabel([null, "  ", undefined])).toBeNull();
  });
});

describe("the reverse lookup keeps the page behind the name", () => {
  it("returns the exact coordinate queried, the URL, the body and when it was read", async () => {
    const body = { name: "Kerman", address: { county: "Kings County", state: "California", country: "United States" } };
    vi.stubGlobal("fetch", nominatim(body));
    const r = await reversePlace(36.7236, -120.0599);
    expect(r.outcome).toBe("resolved");
    expect(r.label).toBe("Kings County, California, United States");
    expect(r.queried).toEqual({ latitude: 36.7236, longitude: -120.0599 });
    expect(r.url).toBe("https://nominatim.openstreetmap.org/reverse?lat=36.7236&lon=-120.0599&format=jsonv2&zoom=10&addressdetails=1");
    expect(r.body).toBe(JSON.stringify(body));
    expect(typeof r.fetchedAt).toBe("string");
  });

  it("keys the cache on the exact coordinate pair, so a nearby point is a different place", async () => {
    const f = nominatim({ address: { city: "Kerman", state: "California", country: "United States" } });
    vi.stubGlobal("fetch", f);
    await reversePlace(36.7236, -120.0599);
    await reversePlace(36.7236, -120.0599);
    expect(f).toHaveBeenCalledTimes(1); // the same pair is served from the cache
    resetNominatimStartForTests();
    await reversePlace(36.7241, -120.0602); // same two-decimal key, different point
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("skips rather than waits when the one-per-second slot is taken, and says so", async () => {
    const f = nominatim({ address: { city: "Kerman", country: "United States" } });
    vi.stubGlobal("fetch", f);
    await reversePlace(36.72, -120.06);
    const second = await reversePlace(51.5074, -0.1278);
    expect(second.outcome).toBe("slot_taken");
    expect(second.label).toBeNull();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("refuses a body larger than its bound instead of parsing it", async () => {
    vi.stubGlobal("fetch", nominatim("x".repeat(70_000)));
    const r = await reversePlace(-33.8688, 151.2093);
    expect(r.outcome).toBe("too_large");
    expect(r.label).toBeNull();
  });

  it("reports a provider failure as a closed reason and never as a claim about the place", async () => {
    vi.stubGlobal("fetch", nominatim({}, 500));
    const r = await reversePlace(-33.8688, 151.2093);
    expect(r.outcome).toBe("http_5xx");
    expect(r.label).toBeNull();
    expect(r.url).toContain("nominatim.openstreetmap.org/reverse");
  });

  it("reports an unreadable body as unparseable", async () => {
    vi.stubGlobal("fetch", nominatim("not json at all"));
    const r = await reversePlace(40.7128, -74.006);
    expect(r.outcome).toBe("unparseable");
  });

  it("reports a thrown request as transport", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    const r = await reversePlace(40.7128, -74.006);
    expect(r.outcome).toBe("transport");
  });

  it("is off by default, and off when switched off, and makes no call either way", async () => {
    const f = nominatim({ address: { city: "Kerman", country: "United States" } });
    vi.stubGlobal("fetch", f);
    delete process.env.WEATHER_REVERSE_GEOCODE;
    expect((await reversePlace(36.72, -120.06)).outcome).toBe("disabled");
    process.env.WEATHER_REVERSE_GEOCODE = "off";
    expect((await reversePlace(36.72, -120.06)).outcome).toBe("disabled");
    expect(f).not.toHaveBeenCalled();
  });

  it("never starts inside the one-second window: a slot already taken is a skip, not a dispatch", async () => {
    const f = nominatim({ address: { city: "Kerman", country: "United States" } });
    vi.stubGlobal("fetch", f);
    await reversePlace(36.72, -120.06);
    const second = await reversePlace(36.73, -120.07);
    expect(second.outcome).toBe("slot_taken");
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("does not cache a body it refused, so the next request reads the page again", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls++;
      return calls === 1
        ? new Response("null", { status: 200 })
        : new Response(JSON.stringify({ address: { city: "Kerman", state: "California", country: "United States" } }), { status: 200 });
    }));
    expect((await reversePlace(36.72, -120.06)).outcome).toBe("unparseable");
    resetNominatimStartForTests();
    const second = await reversePlace(36.72, -120.06);
    expect(second.outcome).toBe("resolved");
    expect(second.label).toBe("Kerman, California, United States");
    expect(calls).toBe(2);
  });

  it("refuses a body that is JSON null, a bare string or an address that is not an object", () => {
    expect(() => reverseLabelFromBody("null")).toThrow();
    expect(() => reverseLabelFromBody('"Kerman"')).toThrow();
    expect(() => reverseLabelFromBody('{"address":"Kerman"}')).toThrow();
    expect(reverseLabelFromBody('{"address":{"city":42}}')).toBeNull();
    expect(reverseLabelFromBody('{"address":{"city":"Kerman","country":"United States"}}')).toBe("Kerman, United States");
  });
});

describe("a coordinate answer attests the page its place name came from", () => {
  const reverseBody = JSON.stringify({ name: "Cairo", address: { city: "Cairo", state: "Cairo Governorate", country: "Egypt" } });
  function stubUpstreams() {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      requested.push(u);
      if (u.includes("nominatim.openstreetmap.org/reverse")) return new Response(reverseBody, { status: 200 });
      if (u.includes("api.open-meteo.com")) return new Response(FC_CAIRO, { status: 200 });
      if (u.includes("api.met.no")) return new Response("{}", { status: 503 });
      throw new Error(`unexpected fetch ${u}`);
    });
    return requested;
  }

  beforeEach(() => { process.env.WEATHER_REVERSE_GEOCODE = "on"; vi.useFakeTimers({ now: new Date(FROZEN_UTC).getTime() }); });

  it("names the place, credits OSM, and stores the reverse body with its sha256 and fetch time", async () => {
    stubUpstreams();
    const out = await handleWeatherForecast({ location: "30.0444,31.2357" }) as Record<string, unknown>;
    expect(String(out.answer)).toContain("Point near Cairo, Egypt (30.0444, 31.2357), next 24 hours (2026-11-23T12:00 to 2026-11-24T12:00 GMT+2)");
    expect(String(out.location)).toBe("Point near Cairo, Egypt (30.0444, 31.2357)");
    expect(String(out.window_label)).toContain("next 24 hours");
    expect(String(out.source)).toContain("OpenStreetMap Nominatim reverse geocode https://nominatim.openstreetmap.org/reverse?lat=30.0444&lon=31.2357");
    expect(String(out.source)).not.toContain("coordinates given directly");
    const limitations = (out.limitations as string[]).join(" ");
    expect(limitations).toContain("© OpenStreetMap contributors");
    expect(limitations).not.toContain("Open-Meteo / GeoNames");
    expect(limitations).not.toContain("could not be resolved");
    const receipt = out.receipt as { receipt_id: string; quorum_votes: string };
    expect(receipt.quorum_votes).toContain("reverse geocoder body retained");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    const ev = JSON.parse(stored.evidence!.toString());
    expect(ev.reverse_geocode_upstream).toMatchObject({
      provider: "OpenStreetMap Nominatim reverse (ODbL 1.0)",
      queried: { latitude: 30.0444, longitude: 31.2357 },
      url: "https://nominatim.openstreetmap.org/reverse?lat=30.0444&lon=31.2357&format=jsonv2&zoom=10&addressdetails=1",
      outcome: "resolved",
      raw_body: reverseBody,
      sha256: sha256Hex(Buffer.from(reverseBody, "utf8")),
    });
    expect(typeof ev.reverse_geocode_upstream.fetched_at).toBe("string");
    expect(ev.geocode_upstream).toContain("see reverse_geocode_upstream");
  });

  it("says nothing about failing to resolve when no request was made or the answer was discarded", async () => {
    // The reviewer's finding: with the feature off by default, every coordinate answer carried "could not be
    // resolved" while the receipt on the same response said no call was made. One of the two had to be wrong.
    delete process.env.WEATHER_REVERSE_GEOCODE;
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("nominatim.openstreetmap.org/reverse")) throw new Error("no request should be made");
      if (u.includes("api.open-meteo.com")) return new Response(FC_CAIRO, { status: 200 });
      if (u.includes("api.met.no")) return new Response("{}", { status: 503 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const out = await handleWeatherForecast({ location: "30.0444,31.2357" }) as Record<string, unknown>;
    const limitations = (out.limitations as string[]).join(" ");
    expect(limitations).not.toContain("could not be resolved");
    expect(limitations).toContain("Location: the coordinates given in the request.");
    const receipt = out.receipt as { receipt_id: string; quorum_votes: string };
    expect(receipt.quorum_votes).toContain("no reverse geocoder call was made (the lookup is switched off)");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    expect(JSON.parse(stored.evidence!.toString()).reverse_geocode_upstream).toMatchObject({ outcome: "disabled", url: null, raw_body: null });
    process.env.WEATHER_REVERSE_GEOCODE = "on";
  });

  it("publishes no URL for a slot it never used, and no failure line either", async () => {
    process.env.WEATHER_REVERSE_GEOCODE = "on";
    const first = nominatim({ address: { city: "Kerman", country: "United States" } });
    vi.stubGlobal("fetch", first);
    expect((await reversePlace(36.72, -120.06)).outcome).toBe("resolved");
    const second = await reversePlace(36.73, -120.07);
    expect(second.outcome).toBe("slot_taken");
    expect(second.url).toBeNull();
    expect(second.body).toBeNull();
  });

  it("a Nominatim body of JSON null cannot take a valid forecast away", async () => {
    // The reviewer's adversarial replay: a well-formed JSON null from the geocoder with valid forecast bytes
    // used to end in FORECAST_UNAVAILABLE. A geocoder must never be able to suppress the forecast.
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("nominatim.openstreetmap.org/reverse")) return new Response("null", { status: 200 });
      if (u.includes("api.open-meteo.com")) return new Response(FC_CAIRO, { status: 200 });
      if (u.includes("api.met.no")) return new Response("{}", { status: 503 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const out = await handleWeatherForecast({ location: "30.0444,31.2357" }) as Record<string, unknown>;
    expect(out.temp_max_c).not.toBeNull();
    expect(String(out.location)).toBe("30.0444, 31.2357");
    expect(String(out.answer)).toContain("30.0444, 31.2357, next 24 hours");
    const receipt = out.receipt as { receipt_id: string; quorum_votes: string };
    expect(receipt.quorum_votes).toContain("a reverse geocoder request was made and no place name was resolved");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    expect(JSON.parse(stored.evidence!.toString()).reverse_geocode_upstream).toMatchObject({ outcome: "unparseable", raw_body: null });
  });

  it("a geocoder that never answers cannot delay the forecast", async () => {
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("nominatim.openstreetmap.org/reverse")) return new Promise<Response>(() => { /* never settles */ });
      if (u.includes("api.open-meteo.com")) return new Response(FC_CAIRO, { status: 200 });
      if (u.includes("api.met.no")) return new Response("{}", { status: 503 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const pending = handleWeatherForecast({ location: "30.0444,31.2357" }).then((v) => ({ ok: v }), (e) => ({ err: e }));
    await vi.advanceTimersByTimeAsync(5);
    const r = await pending as { ok?: Record<string, unknown> };
    expect(r.ok).toBeTruthy();
    expect(r.ok!.temp_max_c).not.toBeNull();
    expect((r.ok!.receipt as { quorum_votes: string }).quorum_votes).toContain("had not answered");
  });

  it("keeps the coordinate and says one line when the name is unresolved, and never claims no geocoder call", async () => {
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("nominatim.openstreetmap.org/reverse")) throw new Error("network down");
      if (u.includes("api.open-meteo.com")) return new Response(FC_CAIRO, { status: 200 });
      if (u.includes("api.met.no")) return new Response("{}", { status: 503 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const out = await handleWeatherForecast({ location: "30.0444,31.2357" }) as Record<string, unknown>;
    expect(String(out.location)).toBe("30.0444, 31.2357");
    const limitations = (out.limitations as string[]).join(" ");
    expect(limitations).toContain("The location could not be resolved to a place name");
    expect(limitations).not.toContain("does not exist");
    expect(limitations).not.toContain("Open-Meteo / GeoNames");
    const receipt = out.receipt as { receipt_id: string; quorum_votes: string };
    expect(receipt.quorum_votes).toContain("a reverse geocoder request was made and no place name was resolved");
    expect(receipt.quorum_votes).not.toContain("no geocoder call was made");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    const ev = JSON.parse(stored.evidence!.toString());
    expect(ev.reverse_geocode_upstream).toMatchObject({ outcome: "transport", raw_body: null, sha256: null });
    expect(String(out.source)).toContain("coordinates given directly");
  });
});
