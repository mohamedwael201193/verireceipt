import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/weather-forecast-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { resetForecastSourcesForTests(); vi.unstubAllGlobals(); vi.useRealTimers(); });
import {resetForecastSourcesForTests} from '../src/handlers/forecastSourceCache';
import { handleWeatherForecast, resolveGeocode } from "../src/handlers/weatherForecast";
import { isCallerRefusal } from "../src/core/errors";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";

// Fixtures are real upstream bodies retrieved 2026-11-23 (Cairo). The
// suite freezes wall time inside the forecast window the fixture
// covers — the same anti-rot doctrine as the pinned-block route tests.
const FX = join(__dirname, "fixtures/weather-forecast");
const GEO_CAIRO = readFileSync(join(FX, "geocode-cairo.json"), "utf8");
const GEO_CAIRO_EG = readFileSync(join(FX, "geocode-cairo-egypt.json"), "utf8");
const GEO_NOMATCH = readFileSync(join(FX, "geocode-nomatch.json"), "utf8");
const FC_CAIRO = readFileSync(join(FX, "forecast-cairo.json"), "utf8");
// The fixture covers 2026-11-23T00:00..2026-11-24T23:00 Africa/Cairo
// (UTC+2). Freeze at 10:00 UTC = 12:00 local.
const FROZEN_UTC = "2026-11-23T10:00:00Z";

function stub(opts: { geoBody?: string; geoDown?: boolean; fcDown?: boolean } = {}): string[] {
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    requested.push(u);
    if (u.includes("geocoding-api.open-meteo.com")) {
      if (opts.geoDown) throw new Error("geocoder outage");
      if (u.includes("name=Cairo%2C+Egypt") || u.includes("name=Cairo%2C%20Egypt")) return new Response(GEO_CAIRO_EG, { status: 200 });
      if (opts.geoBody) return new Response(opts.geoBody, { status: 200 });
      return new Response(GEO_CAIRO, { status: 200 });
    }
    if (u.includes("api.open-meteo.com")) {
      if (opts.fcDown) throw new Error("forecast outage");
      return new Response(FC_CAIRO, { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  });
  return requested;
}
beforeEach(() => vi.useFakeTimers({ now: new Date(FROZEN_UTC).getTime() }));

// Expected window stats computed from the fixture itself: local Cairo
// hour 2026-11-23T12:00 + 24h.
function expectedWindow(hours: number): { max: number; min: number } {
  const d = JSON.parse(FC_CAIRO);
  const i = d.hourly.time.findIndex((t: string) => t >= "2026-11-23T12:00");
  const temps = d.hourly.temperature_2m.slice(i, i + hours).filter((t: number | null) => t !== null);
  return { max: Math.max(...temps), min: Math.min(...temps) };
}



describe("WEATHER_FORECAST_GENERAL", () => {
  it("requests one extra forecast day so a 24h window after local midnight is coverable (live bug pin)", async () => {
    // Live on 2026-11-23 a 24h window 422'd: forecast_days=1 makes
    // Open-Meteo return only today's local hours (00:00-23:00), so a
    // window starting after hour 00 is never covered. The handler must
    // ask for ceil(window/24)+1 days.
    const requested = stub();
    await handleWeatherForecast({ location: "Cairo, Egypt" });
    const fc = requested.find((u) => u.includes("api.open-meteo.com/v1/forecast"));
    expect(fc).toBeDefined();
    expect(fc).toContain("forecast_days=2");
  });
  it("a qualified place name resolves, names place+coords, and the window stats match the fixture exactly", async () => {
    stub();
    const result = await handleWeatherForecast({ location: "Cairo, Egypt" });
    expect(String(result.location)).toContain("Cairo");
    expect(String(result.location)).toContain("Egypt");
    expect(String(result.location)).toContain("30.0626");
    const exp = expectedWindow(24);
    expect(result.temp_max_c).toBe(exp.max);
    expect(result.temp_min_c).toBe(exp.min);
    // when is the machine-readable UTC interval; the local clock stays in the answer prose.
    expect(String(result.when)).toBe("2026-11-23T10:00:00Z/2026-11-24T10:00:00Z");
    // The answer leads with the resolved place and its coordinates, then the window in hours, then the
    // modal condition, the high, the low and the chance of precipitation: the register the leader on this
    // intent publishes. The clock span stays in `when` and in the window label the fields carry.
    expect(String(result.answer)).toContain("Cairo, Egypt (30.0626, 31.2497), next 24 hours (2026-11-23T12:00 to 2026-11-24T12:00 GMT+2):");
    expect(String(result.when)).toContain("2026-11-23T10:00:00Z/2026-11-24T10:00:00Z");
    // The caveat moved out of the answer body into a named field; the answer states the forecast.
    expect((result.limitations as string[]).join(" ")).toContain("not a measurement");
    expect(String(result.answer)).toContain("°C");
    expect(String(result.answer)).not.toContain("not a measurement");
  });
  it("bare Cairo selects provider rank1 and discloses non-uniqueness", async () => {
    stub(); const result = await handleWeatherForecast({ location: "Cairo" });
    expect(String(result.location)).toContain("Egypt");
    // Which place was chosen is disclosed in limitations now, not in the answer body.
    expect(String((result.limitations as string[]).join(" "))).toContain("rank 1, provider order; not confirmed unique");
    expect(String(result.answer)).not.toContain("rank 1, provider order");
    expect(String((result.limitations as string[]).join(" "))).toContain("10 matches returned");
    const ev = await getReceiptEvidence((result.receipt as any).receipt_id);
    const evidence = JSON.parse(ev.evidence!.toString());
    expect(evidence.geocode_upstream.raw_body).toBe(GEO_CAIRO);
    expect(evidence.location_selection).toContain("rank 1");
  });
  it("an unresolvable name is 422 PLACE_NOT_FOUND", async () => {
    stub({ geoBody: GEO_NOMATCH });
    await expect(handleWeatherForecast({ location: "Xqzzwibble" })).rejects.toMatchObject({ status: 422, code: "PLACE_NOT_FOUND" });
  });
  it("direct lat,lon skips the place-name geocoder and never publishes our own note as the location", async () => {
    process.env.WEATHER_REVERSE_GEOCODE = "on";
    const requested = stub();
    const result = await handleWeatherForecast({ location: "30.06,31.25" });
    // The forward (place-name) geocoder is not used for a coordinate pair.
    expect(requested.some((u) => u.includes("geocoding-api"))).toBe(false);
    expect(requested.some((u) => u.includes("api.open-meteo.com/v1/forecast"))).toBe(true);
    // The published location is a place name or the coordinates themselves. The old
    // "(coordinates given directly, not geocoded)" was a note to ourselves printed to the reader.
    expect(String(result.location)).not.toContain("coordinates given directly");
    expect(String(result.location)).toContain("30.0600, 31.2500");
    // With no name resolved, the answer says the name could not be resolved, in the answer's own words,
    // and says nothing about why or about the world.
    const limitations = (result.limitations as string[]).join(" ");
    expect(limitations).toContain("The location could not be resolved to a place name");
    expect(limitations).not.toContain("not geocoded");
    expect(limitations).not.toContain("does not exist");
    expect(result.temp_max_c).toBe(expectedWindow(24).max);
    // The reverse lookup WAS made and failed here, so the receipt must not say no geocoder was called.
    const note = String((result.receipt as { quorum_votes: string }).quorum_votes);
    expect(note).toContain("a reverse geocoder request was made and no place name was resolved");
    expect(note).not.toContain("no geocoder call was made");
  });
  it("window_hours bounds are enforced (1..240, integer) and out-of-range lat,lon is 400", async () => {
    stub();
    await expect(handleWeatherForecast({ location: "Cairo, Egypt", window_hours: "0" })).rejects.toMatchObject({ status: 400, code: "INVALID_WINDOW" });
    // 241 is clamped to the 240-hour maximum rather than refused; on this short fixture the clamped
    // window then exceeds what the fixture covers, so the refusal is about coverage, not the bound.
    const clamped = await handleWeatherForecast({ location: "Cairo, Egypt", window_hours: "241" }).catch((e) => e);
    expect(clamped.code).not.toBe("INVALID_WINDOW");
    await expect(handleWeatherForecast({ location: "Cairo, Egypt", window_hours: "abc" })).rejects.toMatchObject({ status: 400 });
    await expect(handleWeatherForecast({ location: "91,0" })).rejects.toMatchObject({ status: 400 });
    await expect(handleWeatherForecast({})).rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
  });
  it("a window longer than the retrieved forecast is refused, never extrapolated", async () => {
    stub();
    // 48h from 12:00 local exceeds the fixture's 48 half-used hours.
    await expect(handleWeatherForecast({ location: "30.06,31.25", window_hours: "40" })).rejects.toMatchObject({ status: 422, code: "FORECAST_WINDOW_UNCOVERED" });
  });
  it("fails closed when the geocoder or the forecast API is down", async () => {
    stub({ geoDown: true });
    await expect(handleWeatherForecast({ location: "Cairo, Egypt" })).rejects.toMatchObject({ status: 502, code: "UPSTREAM_UNREACHABLE" });
    stub({ fcDown: true });
    await expect(handleWeatherForecast({ location: "30.06,31.25" })).rejects.toMatchObject({ status: 502, code: "UPSTREAM_UNREACHABLE" });
  });
  it("the receipt is persisted and evidence carries both upstream sha256s and the model-not-measurement note", async () => {
    stub();
    const result = await handleWeatherForecast({ location: "Cairo, Egypt" });
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; intent: string; quorum_votes: string };
    expect(receipt.intent).toBe("WEATHER_FORECAST_GENERAL");
    // A geocoded place did read the geocoder, and the note says so.
    expect(receipt.quorum_votes).toContain("geocoder retained");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    const ev = String(stored.evidence);
    expect(ev).toContain("geocoding-api.open-meteo.com");
    expect(ev).toContain("api.open-meteo.com/v1/forecast");
    expect(ev).toContain("NOT a measurement");
  });
  it("resolveGeocode selects provider order with validated coordinates", () => {
    expect(resolveGeocode(GEO_CAIRO, "Cairo").country).toBe("Egypt");
    const hit = resolveGeocode(GEO_CAIRO_EG, "Cairo, Egypt");
    expect(hit.country).toBe("Egypt");
    expect(hit.name).toBe("Cairo");
  });
  it("GET /v1/weather-forecast is wired and returns the envelope; missing location is 400", async () => {
    stub();
    const app = await buildServer();
    const ok = await app.inject({ method: "GET", url: "/v1/weather-forecast?location=Cairo%2C%20Egypt" });
    expect(ok.statusCode).toBe(200);
    const body = ok.json() as { receipt: { intent: string }; temp_max_c: number };
    expect(body.receipt.intent).toBe("WEATHER_FORECAST_GENERAL");
    expect(body.temp_max_c).toBe(expectedWindow(24).max);
    const bad = await app.inject({ method: "GET", url: "/v1/weather-forecast" });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });
});

describe("WEATHER_FORECAST_GENERAL space-separated city+country (no comma)", () => {
  const GEO_MULTI = JSON.stringify({ results: [
    { name: "Cairo", latitude: 30.0444, longitude: 31.2357, country: "Egypt", country_code: "EG", admin1: "Al Qahirah" },
    { name: "Cairo", latitude: 39.9836, longitude: -89.1337, country: "United States", country_code: "US", admin1: "Illinois" },
  ]});
  const GEO_EMPTY = JSON.stringify({ results: [] });
  function stubSplit(opts: { cityBody?: string } = {}): void {
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("geocoding-api.open-meteo.com")) {
        if (u.includes("name=Cairo%20Egypt")) return new Response(GEO_EMPTY, { status: 200 });
        if (u.includes("name=Cairo")) return new Response(opts.cityBody ?? GEO_MULTI, { status: 200 });
        return new Response(GEO_EMPTY, { status: 200 });
      }
      if (u.includes("api.open-meteo.com")) return new Response(FC_CAIRO, { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    });
  }
  it("\"Cairo Egypt\" resolves through the country qualifier and names the resolved place", async () => {
    stubSplit();
    const result = await handleWeatherForecast({ location: "Cairo Egypt" });
    expect(String(result.location)).toContain("Cairo");
    expect(String(result.location)).toContain("Egypt");
    expect(String(result.location)).toContain("30.0444");
  });
  it("several country-qualified matches disclose rank1 rather than claim uniqueness", async () => {
    stubSplit({ cityBody: JSON.stringify({ results: [
      { name: "Cairo", latitude: 30.0444, longitude: 31.2357, country: "Egypt", country_code: "EG" },
      { name: "New Cairo", latitude: 30.03, longitude: 31.47, country: "Egypt", country_code: "EG" },
    ]}) });
    const result = await handleWeatherForecast({ location: "Cairo Egypt" });
    expect(result.location).toContain("Cairo");
    expect(String((result.limitations as string[]).join(" "))).toContain("rank 1 among 2 country-matching results");
    expect(String((result.limitations as string[]).join(" "))).toContain("2 total upstream matches");
  });
  it("country retry discloses filtered rank when the selected country is upstream second", async () => {
    stubSplit({ cityBody: JSON.stringify({ results: [
      { name: "Cairo", latitude: 39.98, longitude: -89.13, country: "United States", country_code: "US" },
      { name: "Cairo", latitude: 30.0444, longitude: 31.2357, country: "Egypt", country_code: "EG" },
    ] }) });
    const result = await handleWeatherForecast({ location: "Cairo Egypt" });
    expect(result.location).toContain("Egypt");
    expect(String((result.limitations as string[]).join(' '))).toContain('rank 1 among 1 country-matching results for "egypt" (2 total upstream matches; provider order within country filter; not confirmed unique)');
    expect(result.answer).not.toContain("1 matches returned (rank 1, provider order");
    const stored = await getReceiptEvidence((result.receipt as any).receipt_id);
    const evidence = JSON.parse(stored.evidence!.toString());
    expect(JSON.parse(evidence.geocode_upstream.raw_body).results[0].country).toBe("United States");
    expect(evidence.location_selection).toContain("country-matching results");
  });
  it("no country match keeps the honest PLACE_NOT_FOUND", async () => {
    stubSplit({ cityBody: GEO_EMPTY });
    await expect(handleWeatherForecast({ location: "Cairo Egypt" })).rejects.toMatchObject({ status: 422, code: "PLACE_NOT_FOUND" });
  });
});

describe("ranked place validation controls",()=>{
 it.each([NaN,91,-91,Infinity,"30"])("rejects invalid top latitude %s without selecting a lower result",latitude=>{
  const body=JSON.stringify({results:[{name:"Bad",latitude,longitude:31},{name:"Cairo",latitude:30,longitude:31}]});
  expect(()=>resolveGeocode(body,"place")).toThrow();
 });
 it("rejects malformed rows and top longitude outside bounds",()=>{
  for(const body of ['null','{"results":{}}','{"results":[{"name":"Bad","latitude":30,"longitude":181}]}'])expect(()=>resolveGeocode(body,"place")).toThrow();
 });
 it("does not sort by a different metric or silently select a lower-ranked hit",()=>{
  const hit=resolveGeocode(JSON.stringify({results:[{name:"First",latitude:1,longitude:2,population:1},{name:"Second",latitude:3,longitude:4,population:9999}]}),"place");
  expect(hit.name).toBe("First");expect(hit.selection).toContain("2 matches returned");
 });
 it("accepts a201-byte place at validation while rejecting257 UTF8 bytes",async()=>{
  const requested=stub({geoBody:GEO_NOMATCH});
  await expect(handleWeatherForecast({location:"A".repeat(201)})).rejects.toMatchObject({code:"PLACE_NOT_FOUND"});expect(requested).toHaveLength(1);
  await expect(handleWeatherForecast({location:"A".repeat(257)})).rejects.toMatchObject({status:400,code:"INVALID_LOCATION"});expect(requested).toHaveLength(1);
 });
});

describe('complete typed forecast window, not partial extrema',()=>{
 function altered(change:(d:any)=>void){const d=JSON.parse(FC_CAIRO);change(d);vi.stubGlobal('fetch',async()=>new Response(JSON.stringify(d)));}
 it.each([null,'30',61,-91])('rejects one invalid selected temperature %s instead of filtering it',async value=>{
  altered(d=>d.hourly.temperature_2m[12]=value);
  await expect(handleWeatherForecast({location:'30.06,31.25'})).rejects.toMatchObject({code:'FORECAST_MALFORMED'});
 });
 it.each(['units','offset','precip','codes','gap','duplicate','starts-late'])('rejects %s without fabricating a complete forecast',async mode=>{
  altered(d=>{
   if(mode==='units')d.hourly_units.temperature_2m='°F';
   if(mode==='offset')delete d.utc_offset_seconds;
   if(mode==='precip')d.hourly.precipitation_probability[12]=101;
   if(mode==='codes')d.hourly.weather_code[12]=999;
   if(mode==='gap')d.hourly.time[13]='2026-11-23T14:00';
   if(mode==='duplicate')d.hourly.time[13]=d.hourly.time[12];
   if(mode==='starts-late'){for(const key of Object.keys(d.hourly))d.hourly[key]=d.hourly[key].slice(13);}
  });
  await expect(handleWeatherForecast({location:'30.06,31.25'})).rejects.toMatchObject({code:mode==='starts-late'?'FORECAST_WINDOW_UNCOVERED':'FORECAST_MALFORMED'});
 });
 it('valid fixture extrema stay unchanged and actual forecast bytes are recoverable with matching hash',async()=>{
  stub();const out=await handleWeatherForecast({location:'30.06,31.25'});expect(out.temp_max_c).toBe(expectedWindow(24).max);
  const stored=await getReceiptEvidence((out.receipt as any).receipt_id);const evidence=JSON.parse(stored.evidence!.toString());
  expect(evidence.forecast_upstream.raw_body).toBe(FC_CAIRO);expect(sha256Hex(evidence.forecast_upstream.raw_body)).toBe(evidence.forecast_upstream.sha256);
 });
});

describe("a caller-shaped refusal is refused whatever threw it", () => {
  it("reads the status off any object, not only an ApiError", () => {
    expect(isCallerRefusal(Object.assign(new Error("plain"), { status: 422 }))).toBe(true);
    expect(isCallerRefusal(Object.assign(new Error("plain"), { status: 400 }))).toBe(true);
    expect(isCallerRefusal({ status: 404 })).toBe(true);
    expect(isCallerRefusal({ status: 499 })).toBe(true);
    expect(isCallerRefusal({ status: 500 })).toBe(false);
    expect(isCallerRefusal(Object.assign(new Error("upstream"), { status: 502 }))).toBe(false);
    expect(isCallerRefusal({ status: 0 })).toBe(false);
    expect(isCallerRefusal({ status: Number.NaN })).toBe(false);
    expect(isCallerRefusal(Object.assign(new Error("shape"), { status: "422" }))).toBe(false);
    expect(isCallerRefusal(new Error("no status"))).toBe(false);
    expect(isCallerRefusal(null)).toBe(false);
    expect(isCallerRefusal(undefined)).toBe(false);
  });
});

// The two Open-Meteo hosts serve the same forecast product from the same model (their hourly
// series are not identical everywhere). When the busiest one rate-limits this egress, the other
// must answer before any other source is considered, and the receipt must name the host that
// actually served the body.
describe("WEATHER_FORECAST_GENERAL Open-Meteo host fallback", () => {
  beforeEach(() => { vi.useFakeTimers({ now: new Date(FROZEN_UTC).getTime() }); });
  it("a 429 from the busiest host is answered by the other host, no fallback disclosure", async () => {
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url); requested.push(u);
      if (u.includes("geocoding-api.open-meteo.com")) return new Response(GEO_CAIRO, { status: 200 });
      if (u.startsWith("https://api.open-meteo.com/")) return new Response("{}", { status: 429 });
      if (u.startsWith("https://historical-forecast-api.open-meteo.com/")) return new Response(FC_CAIRO, { status: 200 });
      throw new Error("unexpected fetch " + u);
    });
    const p = handleWeatherForecast({ location: "Cairo, Egypt" });
    const settled = p.then((v) => ({ ok: v }), (e) => ({ err: e }));
    await vi.advanceTimersByTimeAsync(2000);
    const r = await settled as { ok?: Record<string, unknown> };
    expect(r.ok).toBeTruthy();
    const out = r.ok!;
    expect(out.forecast_source).toBeUndefined();
    expect(String(out.answer)).not.toContain("fallback");
    expect(typeof out.precipitation_probability_pct).toBe("number");
    // The busiest host is tried once, and the failover to the other host is its retry: the second
    // host keeps the single retry budget so a failover never doubles the wait before the fallback.
    expect(requested.filter((u) => u.startsWith("https://api.open-meteo.com/")).length).toBe(1);
    const mirror = requested.filter((u) => u.startsWith("https://historical-forecast-api.open-meteo.com/"));
    expect(mirror.length).toBe(1);
    expect(mirror[0]).toContain("hourly=temperature_2m,precipitation_probability,weather_code");
    const receipt = out.receipt as { upstream_url: string };
    expect(receipt.upstream_url.startsWith("https://historical-forecast-api.open-meteo.com/v1/forecast?")).toBe(true);
  });
});

// A window longer than the intent's 240-hour maximum is clamped to it and the answer says so; a
// zero or non-integer window is still refused. lat and lon sent as separate parameters are the same
// question as location="lat,lon" and are answered rather than refused.
describe("WEATHER_FORECAST_GENERAL request shape", () => {
  function longBody(hours: number): string {
    const d = JSON.parse(FC_CAIRO);
    const base = d.hourly;
    for (const key of ["time", "temperature_2m", "precipitation_probability", "weather_code"]) {
      const seed = base[key].slice();
      base[key] = Array.from({ length: hours }, (_, i) => key === "time"
        ? new Date(Date.parse(seed[0] + ":00Z") + i * 3600000).toISOString().slice(0, 16)
        : seed[i % seed.length]);
    }
    return JSON.stringify(d);
  }
  it("clamps a window above 240 hours to 240 and discloses the clamp", async () => {
    vi.useFakeTimers({ now: new Date(FROZEN_UTC).getTime() });
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("geocoding-api.open-meteo.com")) return new Response(GEO_CAIRO, { status: 200 });
      if (u.includes("api.open-meteo.com")) return new Response(longBody(264), { status: 200 });
      if (u.includes("api.met.no")) return new Response("{}", { status: 503 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const out = await handleWeatherForecast({ location: "Cairo, Egypt", window_hours: "300" });
    expect(out.window_hours).toBe(240);
    const lim = String((out.limitations as string[]).join(" "));
    expect(lim).toContain("Requested window of 300 hours was clamped to the 240-hour maximum");
  });
  it("lat and lon sent separately are answered as the coordinate pair", async () => {
    vi.useFakeTimers({ now: new Date(FROZEN_UTC).getTime() });
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (u.includes("api.open-meteo.com")) return new Response(FC_CAIRO, { status: 200 });
      if (u.includes("api.met.no")) return new Response("{}", { status: 503 });
      throw new Error(`unexpected fetch ${u}`);
    });
    const out = await handleWeatherForecast({ lat: "30.0626", lon: "31.2497" });
    expect(out.temp_max_c).toBeTypeOf("number");
    expect(JSON.stringify(out.place)).toContain('"matched_on":"coordinates"');
    expect(JSON.stringify(out.place)).toContain('"requested":"30.0626,31.2497"');
  });
});
