import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/weather-forecast-met-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { resetForecastSourcesForTests } from "../src/handlers/forecastSourceCache";
import { resetMetBudgetForTests } from "../src/handlers/metForecast";
import { handleWeatherForecast } from "../src/handlers/weatherForecast";
import { metCondition } from "../src/handlers/weatherForecastFallback";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";

const FX = join(__dirname, "fixtures/weather-forecast");
const GEO_MIAMI = readFileSync(join(FX, "geocode-miami.json"), "utf8");
const MET_MIAMI = readFileSync(join(FX, "met-locationforecast-miami-20261128T0708Z.json"), "utf8");
const GEO_CAIRO = readFileSync(join(FX, "geocode-cairo.json"), "utf8");
const FC_CAIRO = readFileSync(join(FX, "forecast-cairo.json"), "utf8");
// Miami is UTC-5 in late November. 08:00Z = 03:00 local; the MET capture starts 06:00Z and is hourly to 2026-11-30T18:00Z.
const FROZEN_MIAMI = "2026-11-28T08:00:00Z";
const FROZEN_CAIRO = "2026-11-23T10:00:00Z";

beforeEach(() => { resetForecastSourcesForTests(); resetMetBudgetForTests(); vi.useFakeTimers({ now: new Date(FROZEN_MIAMI).getTime() }); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function stubMiami(opts: { met?: string | number; geoBody?: string; primary?: number } = {}): string[] {
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url); requested.push(u);
    if (u.includes("geocoding-api.open-meteo.com")) return new Response(opts.geoBody ?? GEO_MIAMI, { status: 200 });
    if (u.includes("api.open-meteo.com")) return new Response("{}", { status: opts.primary ?? 429 });
    if (u.includes("api.met.no")) {
      if (typeof opts.met === "number") return new Response("{}", { status: opts.met });
      return new Response(opts.met ?? MET_MIAMI, { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  });
  return requested;
}
async function run(q: Record<string, string>) { const p = handleWeatherForecast(q); const settled = p.then((v) => ({ ok: v }), (e) => ({ err: e })); await vi.advanceTimersByTimeAsync(2000); return settled; }



// Expected window computed independently from the captured MET body: hourly steps starting at 08:00Z.
function expected(hours: number) {
  const d = JSON.parse(MET_MIAMI);
  const i = d.properties.timeseries.findIndex((r: { time: string }) => r.time === "2026-11-28T08:00:00Z");
  const t = d.properties.timeseries.slice(i, i + hours).map((r: { data: { instant: { details: { air_temperature: number } } } }) => r.data.instant.details.air_temperature);
  return { max: Math.max(...t), min: Math.min(...t) };
}

describe("WEATHER_FORECAST_GENERAL MET Norway fallback", () => {
  it("(a) primary 429 twice, MET answers: disclosed fallback with independent extrema and null probability", async () => {
    const requested = stubMiami();
    const r = await run({ location: "Miami", window_hours: "24" }) as { ok?: Record<string, unknown> };
    expect(r.ok).toBeTruthy();
    const out = r.ok!; const exp = expected(24);
    expect(out.temp_max_c).toBe(exp.max); expect(out.temp_min_c).toBe(exp.min);
    expect(out.precipitation_probability_pct).toBeNull();
    // The fallback carries what the source publishes; probability is not published and says so.
    const extras = out.extras as Record<string, unknown>;
    expect(extras.precipitation_probability_max_pct).toBeNull();
    expect(extras.extra_fields_unavailable).toContain("precipitation_probability_pct");
    expect(out.forecast_source).toBe("met.no locationforecast 2.0 complete (fallback; primary Open-Meteo unavailable)");
    // The provenance disclosure lives in limitations now; the answer states the forecast.
    const lim1 = String((out.limitations as string[]).join(" "));
    expect(lim1).toContain("met.no locationforecast 2.0 complete (fallback; primary Open-Meteo unavailable)");
    expect(lim1).toContain("no precipitation probability available from this source");
    expect(String(out.summary)).toContain("met.no locationforecast 2.0 complete (fallback; primary Open-Meteo unavailable)");
    expect(String(out.answer)).not.toContain("Fallback source:");
    expect(requested.some((u) => u.includes("api.met.no"))).toBe(true);
    const stored = await getReceiptEvidence((out.receipt as { receipt_id: string }).receipt_id);
    const ev = JSON.parse(stored.evidence!.toString());
    expect(ev.forecast_upstream.raw_body).toBe(MET_MIAMI);
    expect(ev.forecast_upstream.url).toMatch(/^https:\/\/api\.met\.no\/weatherapi\/locationforecast\/2\.0\/complete\?lat=25\.7743&lon=-80\.1937$/);
    expect(ev.forecast_upstream.sha256).toBe(sha256Hex(Buffer.from(MET_MIAMI, "utf8")));
    expect(ev.method).toContain("MET Norway model forecast, fallback");
    expect((ev.extras as Record<string, unknown>).precipitation_probability_max_pct).toBeNull();
    expect(ev.precipitation_probability_pct).toBeNull();
  });

  it("(b) primary success path is unchanged and carries no fallback disclosure", async () => {
    vi.setSystemTime(new Date(FROZEN_CAIRO));
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("geocoding-api.open-meteo.com")) return new Response(GEO_CAIRO, { status: 200 });
      if (u.includes("api.open-meteo.com")) return new Response(FC_CAIRO, { status: 200 });
      throw new Error("secondary offline");
    });
    const out = await handleWeatherForecast({ location: "Cairo", window_hours: "24" });
    expect(out.forecast_source).toBeUndefined();
    expect(typeof out.precipitation_probability_pct).toBe("number");
    expect(out.answer as string).not.toContain("fallback");
  });

  it("(c) both sources fail: 502 as before", async () => {
    stubMiami({ met: 503 });
    const r = await run({ location: "Miami", window_hours: "24" }) as { err?: { status: number; code: string } };
    expect(r.err).toMatchObject({ status: 502, code: "UPSTREAM_UNREACHABLE" });
  });

  it("(d) a gap inside the MET window is refused, nothing interpolated", async () => {
    const d = JSON.parse(MET_MIAMI);
    d.properties.timeseries = d.properties.timeseries.filter((r: { time: string }) => r.time !== "2026-11-28T12:00:00Z");
    stubMiami({ met: JSON.stringify(d) });
    const r = await run({ location: "Miami", window_hours: "24" }) as { err?: { status: number; code: string } };
    expect(r.err).toMatchObject({ status: 502, code: "UPSTREAM_UNREACHABLE" });
  });

  it("(e) a 120 h window is answered from the published 6-hourly steps, disclosed, never refused", async () => {
    stubMiami();
    const r = await run({ location: "Miami", window_hours: "120" }) as { ok?: Record<string, unknown> };
    expect(r.ok).toBeTruthy();
    expect(r.ok!.sampling).toBe("sampled");
    // The source's 6-hourly steps are not aligned to this window's start, so its last published
    // step inside a 120 h window is at +117 h and the coverage counts that hour: 119 of 120.
    expect(Number(r.ok!.window_hours_covered)).toBe(119);
    expect(String(r.ok!.answer)).toContain("have no published step");
    expect(String(r.ok!.answer)).toContain("nothing is interpolated");
    const ts = JSON.parse(MET_MIAMI).properties.timeseries as { time: string; data: { instant: { details: { air_temperature: number } } } }[];
    const start = Date.parse("2026-11-28T08:00:00Z"), end = start + 120 * 3600000;
    const vals = ts.filter((x) => Date.parse(x.time) >= start && Date.parse(x.time) <= end).map((x) => x.data.instant.details.air_temperature);
    expect(r.ok!.temp_max_c).toBe(Math.max(...vals));
    expect(r.ok!.temp_min_c).toBe(Math.min(...vals));
  });

  it("(f) coordinates given directly: primary 429, MET answers — disclosed UTC-anchored fallback, no geocoder call", async () => {
    process.env.WEATHER_REVERSE_GEOCODE = "on";
    const requested = stubMiami();
    const r = await run({ location: "25.77427,-80.19366", window_hours: "24" }) as { ok?: Record<string, unknown> };
    expect(r.ok).toBeTruthy();
    const out = r.ok!; const exp = expected(24);
    expect(out.temp_max_c).toBe(exp.max); expect(out.temp_min_c).toBe(exp.min);
    expect(out.precipitation_probability_pct).toBeNull();
    // The fallback carries what the source publishes; probability is not published and says so.
    const extras = out.extras as Record<string, unknown>;
    expect(extras.precipitation_probability_max_pct).toBeNull();
    expect(extras.extra_fields_unavailable).toContain("precipitation_probability_pct");
    expect(out.timezone).toBe("UTC");
    // when is the end-exclusive ISO interval; the local coverage wording stays in the answer.
    expect(out.when).toBe("2026-11-28T08:00:00Z/2026-11-29T08:00:00Z");
    expect(String(out.answer)).toContain("24h window");
    expect(out.forecast_source).toBe("met.no locationforecast 2.0 complete (fallback; primary Open-Meteo unavailable)");
    expect(String((out.limitations as string[]).join(" "))).toContain("no precipitation probability available from this source");
    for (const text of [out.answer, out.summary] as string[]) {
      expect(text).toContain("All times are UTC.");
    }
    // The published location is the coordinate pair itself, not a note about our own geocoding, and the
    // answer says the place name could not be resolved rather than that the place has no name.
    expect(out.answer as string).toContain("25.7743, -80.1937");
    expect(out.answer as string).not.toContain("not geocoded");
    // The fallback path now carries the same one-line location note and the same reverse attestation as the
    // primary path. This assertion used to record the opposite as a known gap.
    expect(String((out.limitations as string[]).join(" "))).toContain("The location could not be resolved to a place name");
    // The receipt's note must not claim no geocoder was called on a request that did call one.
    const note = String((out.receipt as { quorum_votes: string }).quorum_votes);
    expect(note).toContain("a reverse geocoder request was made and no place name was resolved");
    expect(note).not.toContain("no geocoder call was made");
    // The forward place-name geocoder is still bypassed: nothing is invented from a place name.
    expect(requested.some((u) => u.includes("geocoding-api.open-meteo.com"))).toBe(false);
    // The reverse lookup was attempted (this stub throws for it) and is attested with its closed reason.
    expect(requested.some((u) => u.includes("nominatim.openstreetmap.org/reverse"))).toBe(true);
    const stored = await getReceiptEvidence((out.receipt as { receipt_id: string }).receipt_id);
    const ev = JSON.parse(stored.evidence!.toString());
    expect(ev.timezone_anchor).toBe("utc");
    expect(ev.geocode_upstream).toContain("see reverse_geocode_upstream");
    expect(ev.reverse_geocode_upstream).toMatchObject({ outcome: "transport", raw_body: null, sha256: null });
    expect(ev.forecast_upstream.raw_body).toBe(MET_MIAMI);
    expect(ev.forecast_upstream.sha256).toBe(sha256Hex(Buffer.from(MET_MIAMI, "utf8")));
    expect(ev.forecast_upstream.url).toMatch(/^https:\/\/api\.met\.no\/weatherapi\/locationforecast\/2\.0\/complete\?lat=25\.7743&lon=-80\.1937$/);
  });

  it("(g) coordinates given directly, both sources fail: 502 naming the primary's class", async () => {
    stubMiami({ met: 503 });
    const r = await run({ location: "25.77427,-80.19366", window_hours: "24" }) as { err?: { status: number; code: string; message: string } };
    expect(r.err).toMatchObject({ status: 502, code: "UPSTREAM_UNREACHABLE" });
    expect(r.err!.message).toContain("HTTP 429 (Too Many Requests)");
    expect(r.err!.message).toContain("MET Norway fallback could not answer");
  });

  it("(h) the 502 names whatever the primary actually returned, never a 429 by default", async () => {
    stubMiami({ primary: 503, met: 503 });
    const r = await run({ location: "25.77427,-80.19366", window_hours: "24" }) as { err?: { status: number; code: string; message: string } };
    expect(r.err).toMatchObject({ status: 502, code: "UPSTREAM_UNREACHABLE" });
    expect(r.err!.message).toContain("HTTP 5xx from the source");
    expect(r.err!.message).not.toContain("429");
    expect(r.err!.message).not.toContain("Too Many Requests");
  });

  it("(i) the fallback runs on the failure itself, not on a status: a primary connection failure still falls back", async () => {
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("api.open-meteo.com")) throw new TypeError("fetch failed");
      if (u.includes("api.met.no")) return new Response(MET_MIAMI, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const r = await run({ location: "25.77427,-80.19366", window_hours: "24" }) as { ok?: Record<string, unknown> };
    expect(r.ok).toBeTruthy();
    expect(r.ok!.forecast_source).toBe("met.no locationforecast 2.0 complete (fallback; primary Open-Meteo unavailable)");
    expect(r.ok!.timezone).toBe("UTC");
  });

  it("a geocoded place whose body carries no timezone stays fail-closed: no offset is invented and MET is never called", async () => {
    const noTz = JSON.parse(GEO_MIAMI); delete noTz.results[0].timezone;
    const requested = stubMiami({ geoBody: JSON.stringify(noTz) });
    const r = await run({ location: "Miami", window_hours: "24" }) as { err?: { status: number; code: string } };
    expect(r.err).toMatchObject({ status: 502, code: "UPSTREAM_UNREACHABLE" });
    // A 502 alone cannot tell fail-closed apart from a MET failure, so assert the request itself.
    expect(requested.some((u) => u.includes("api.met.no"))).toBe(false);
  });

  it("a malformed primary body is not a fallback case", async () => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url); requested.push(u);
      if (u.includes("geocoding-api.open-meteo.com")) return new Response(GEO_MIAMI, { status: 200 });
      if (u.includes("api.open-meteo.com")) return new Response("not json", { status: 200 });
      throw new Error("must not be reached");
    });
    const r = await run({ location: "Miami", window_hours: "24" }) as { err?: { status: number; code: string } };
    expect(r.err).toMatchObject({ status: 502, code: "FORECAST_MALFORMED" });
    expect(requested.some((u) => u.includes("api.met.no"))).toBe(false);
  });
});

// Boundary walk against a real Berlin capture taken 2026-12-12T15:00Z: hourly steps to
// 2026-12-15T06:00Z (index 63), then 6-hourly steps to 2026-12-22T00:00Z. The intent contract allows
// 1..240 h, so no window may be refused while this source covers it, and the window is half-open: a
// step exactly at the window end is outside it.
describe("WEATHER_FORECAST_GENERAL window_hours boundary (6-hourly tail)", () => {
  const MET_LONG = readFileSync(join(FX, "met-locationforecast-berlin-20261212T1500Z.json"), "utf8");
  const ANCHOR = Date.parse("2026-12-12T15:00:00Z");
  const series = (JSON.parse(MET_LONG).properties.timeseries as { time: string; data: { instant: { details: { air_temperature: number } } } }[])
    .map((r) => ({ t: Date.parse(r.time), v: r.data.instant.details.air_temperature }));
  const inside = (hours: number) => series.filter((r) => r.t >= ANCHOR && r.t < ANCHOR + hours * 3600000);
  beforeEach(() => { vi.setSystemTime(new Date("2026-12-12T15:00:00Z")); });

  // hours -> [covered, sampling, steps, max, min, hours without a step]
  const cases: [number, number, "hourly" | "sampled", number, number, number, number][] = [
    [64, 64, "hourly", 64, 4.1, -1.6, 0],
    [65, 64, "sampled", 64, 4.1, -1.6, 1],
    [69, 64, "sampled", 64, 4.1, -1.6, 5],
    [70, 70, "sampled", 65, 8.1, -1.6, 5],
    [72, 70, "sampled", 65, 8.1, -1.6, 7],
    [120, 118, "sampled", 73, 8.7, -1.6, 47],
    [168, 166, "sampled", 81, 8.7, -1.6, 87],
    [240, 226, "sampled", 91, 8.7, -1.6, 149],
  ];
  for (const [hours, covered, sampling, steps, max, min, missing] of cases) {
    it(`${hours} h: ${sampling}, covered ${covered}/${hours}, ${steps} steps, max ${max}, ${missing} h without a step`, async () => {
      stubMiami({ met: MET_LONG });
      const r = await run({ location: "52.52,13.41", window_hours: String(hours) }) as { ok?: Record<string, unknown> };
      expect(r.ok).toBeTruthy();
      expect(r.ok!.sampling).toBe(sampling);
      expect(r.ok!.window_hours_covered).toBe(covered);
      expect(r.ok!.window_hours_requested).toBe(hours);
      expect(r.ok!.temp_max_c).toBe(max);
      expect(r.ok!.temp_min_c).toBe(min);
      expect(r.ok!.hours_without_a_step).toBe(missing);
      const vals = inside(hours).map((x) => x.v);
      expect(vals.length).toBe(steps);
      expect(r.ok!.temp_max_c).toBe(Math.max(...vals));
      expect(r.ok!.temp_min_c).toBe(Math.min(...vals));
      const answer = String(r.ok!.answer);
      if (sampling === "hourly") {
        expect(answer).not.toContain("6-hourly");
        expect(answer).not.toContain("no published step");
      } else {
        expect(answer).toContain("steps this source publishes inside the window");
        expect(answer).toContain("nothing is interpolated");
      }
    });
  }

  it("69 h excludes the step exactly at the window end and names the five missing hours", async () => {
    stubMiami({ met: MET_LONG });
    const r = await run({ location: "52.52,13.41", window_hours: "69" }) as { ok?: Record<string, unknown> };
    const answer = String(r.ok!.answer);
    expect(r.ok!.temp_max_c).toBe(4.1);
    expect(answer).not.toContain("8.1");
    expect(answer).toContain("2026-12-15T07:00 to 2026-12-15T11:00 UTC");
    expect(String(r.ok!.when)).toBe("2026-12-12T15:00:00Z/2026-12-15T07:00:00Z");
    expect(String(r.ok!.answer)).toContain("64h covered of the 69h requested");
  });

  it("70 h keeps the 12:00Z step, which is inside the window, and states the cadence and the gap", async () => {
    stubMiami({ met: MET_LONG });
    const r = await run({ location: "52.52,13.41", window_hours: "70" }) as { ok?: Record<string, unknown> };
    const answer = String(r.ok!.answer);
    expect(r.ok!.temp_max_c).toBe(8.1);
    expect(r.ok!.window_hours_covered).toBe(70);
    expect(r.ok!.hours_without_a_step).toBe(5);
    expect(answer).toContain("hourly steps from 2026-12-12T15:00 to 2026-12-15T06:00 UTC, then one step every 6 h");
    expect(answer).toContain("2026-12-15T07:00 to 2026-12-15T11:00 UTC");
    expect(String(r.ok!.when)).toBe("2026-12-12T15:00:00Z/2026-12-15T13:00:00Z");
    expect(String(r.ok!.answer)).toContain("70h window");
  });

  it("240 h states the cadence, the horizon and every hour without a step", async () => {
    stubMiami({ met: MET_LONG });
    const r = await run({ location: "52.52,13.41", window_hours: "240" }) as { ok?: Record<string, unknown> };
    const answer = String(r.ok!.answer);
    expect(r.ok!.window_hours_covered).toBe(226);
    expect(r.ok!.hours_without_a_step).toBe(149);
    expect(answer).toContain("its forecast ends at 2026-12-22T00:00 UTC");
    expect(answer).toContain("149 h have no published step");
    expect(String(r.ok!.answer)).toContain("226h covered of the 240h requested");
    expect(String(r.ok!.when)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z\/\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/);
  });
});

// The source's published symbol vocabulary: metno/weathericons, weather/legend.csv (41 base
// symbols). A symbol the table does not know makes the whole answer report "condition not
// determined" even though the source published a condition, so every one must be named.
const LEGEND = ["clearsky","cloudy","fair","fog","heavyrain","heavyrainandthunder","heavyrainshowers","heavyrainshowersandthunder","heavysleet","heavysleetandthunder","heavysleetshowers","heavysleetshowersandthunder","heavysnow","heavysnowandthunder","heavysnowshowers","heavysnowshowersandthunder","lightrain","lightrainandthunder","lightrainshowers","lightrainshowersandthunder","lightsleet","lightsleetandthunder","lightsleetshowers","lightsnow","lightsnowandthunder","lightsnowshowers","lightssleetshowersandthunder","lightssnowshowersandthunder","partlycloudy","rain","rainandthunder","rainshowers","rainshowersandthunder","sleet","sleetandthunder","sleetshowers","sleetshowersandthunder","snow","snowandthunder","snowshowers","snowshowersandthunder"];
describe("metCondition names every symbol the source publishes", () => {
  it("covers all 41 legend symbols and their day, night and polartwilight variants", () => {
    for (const code of LEGEND) {
      for (const variant of [code, code + "_day", code + "_night", code + "_polartwilight"]) {
        expect(metCondition(variant), variant).not.toBeNull();
      }
    }
  });
  it("names the sleet family rather than leaving the day undetermined", () => {
    expect(metCondition("lightsleet")).toBe("slight sleet");
    expect(metCondition("sleet")).toBe("moderate sleet");
    expect(metCondition("heavysleet")).toBe("heavy sleet");
    expect(metCondition("lightsleetshowers")).toBe("slight sleet showers");
    expect(metCondition("sleetshowers")).toBe("moderate sleet showers");
    expect(metCondition("heavysleetshowers")).toBe("heavy sleet showers");
    expect(metCondition("snowshowers")).toBe("moderate snow showers");
    expect(metCondition("heavysleet_night")).toBe("heavy sleet");
  });
  it("still leaves a symbol outside the published vocabulary undetermined", () => {
    expect(metCondition("volcanicash")).toBeNull();
    expect(metCondition(null)).toBeNull();
    expect(metCondition(7)).toBeNull();
  });
  it("a real Berlin day whose source publishes sleet reports a condition", async () => {
    // The capture publishes next_1_hours sleet at 09:00Z, then heavysleet for 10:00-12:00Z: the
    // dominant published condition over this window is heavy sleet, which the table could not name
    // before, so the whole answer said the condition could not be determined.
    vi.setSystemTime(new Date("2026-12-13T09:00:00Z"));
    const BERLIN = readFileSync(join(FX, "met-complete-berlin-20261212T1600Z.json"), "utf8");
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("api.open-meteo.com")) return new Response("{}", { status: 429 });
      if (u.includes("api.met.no")) return new Response(BERLIN, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const r = await run({ location: "52.52,13.41", window_hours: "4" });
    expect(r.ok).toBeTruthy();
    expect(r.ok!.condition).toBe("heavy sleet");
    expect(String(r.ok!.answer)).toContain("heavy sleet");
    expect(String(r.ok!.answer)).not.toContain("condition not determined");
  });
});

// A clamped window is a fact about the request, so the fallback answer states it too rather than
// telling the caller they asked for 240 hours when they asked for 300.
it("(g) a window above the maximum is clamped and the fallback says so", async () => {
  stubMiami();
  const r = await run({ location: "Miami", window_hours: "300" });
  expect(r.ok).toBeTruthy();
  const lim = String((r.ok!.limitations as string[]).join(" "));
  expect(lim).toContain("Requested window of 300 hours was clamped to the 240-hour maximum");
  expect(String(r.ok!.answer)).toContain("covered of the 240h requested");
});
