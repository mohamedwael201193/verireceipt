import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/air-quality-place-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { derivePlaceFromText, geocodePlace } from "../src/handlers/airQualityPlace";
import { handleAirQuality } from "../src/handlers/airQuality";
import { buildServer } from "../src/server";

// Both bodies are real Open-Meteo responses captured on 2026-12-07 for the same query the handler
// makes: the geocoder's answer for "Delhi" and the air-quality current block at that place.
const delhiGeo = readFileSync(join(__dirname, "fixtures/air-quality/geocode-delhi.json"), "utf8");
const delhiAqi = readFileSync(join(__dirname, "fixtures/air-quality/open-meteo-delhi-current.json"), "utf8");
const delhiGrid = JSON.parse(delhiAqi).current.time as string;

beforeEach(() => {
  // The handler refuses an observation older than three hours, so the clock is pinned just after
  // the fixture's own upstream hour rather than to a fixed date that would rot.
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(delhiGrid + "Z") + 30 * 60_000);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function stubSources(opts: { geocode?: string; aqi?: string; geocodeStatus?: number } = {}): string[] {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: unknown) => {
    const url = String(typeof input === "string" ? input : (input as { url: string }).url);
    calls.push(url);
    if (url.includes("geocoding-api")) return new Response(opts.geocode ?? delhiGeo, { status: opts.geocodeStatus ?? 200 });
    return new Response(opts.aqi ?? delhiAqi, { status: 200 });
  });
  return calls;
}

describe("AIR_QUALITY_INDEX_GENERAL: a place read out of the question", () => {
  it.each([
    ["What is the current air quality index in Delhi?", "Delhi"],
    ["What is the current AQI in Cairo?", "Cairo"],
    ["air quality in New York City", "New York City"],
    ["Delhi air quality index right now", "Delhi"],
    ["Delhi", "Delhi"],
    ["São Paulo", "São Paulo"],
    ["Tell me the air quality for São Paulo, Brazil today", "São Paulo, Brazil"],
    // A question ends in "?", and the time phrase sits before it: the drawn shape for this intent.
    ["Tell me the air quality for São Paulo, Brazil today?", "São Paulo, Brazil"],
    ["What is the current air quality index in Delhi right now?", "Delhi"],
    ["What is the air quality in Delhi today?", "Delhi"],
    // A trailing qualifier is part of the question, not part of the name.
    ["What is the air quality in Delhi like?", "Delhi"],
    ["What is the air quality in Delhi good or bad?", "Delhi"],
    ["How bad is the air quality in Delhi?", "Delhi"],
    ["What is the air quality in Delhi these days?", "Delhi"],
    ["What is the air quality in Delhi good?", "Delhi"],
    ["Is the air quality in Delhi good?", "Delhi"],
  ])("reads %j as the place %j", (text, expected) => {
    expect(derivePlaceFromText(text)).toBe(expected);
  });

  it.each([
    ["", "empty text"],
    ["   ", "blank text"],
    ["What is the air quality like?", "an air-quality question naming no place"],
    ["30.0444,31.2357", "coordinates, which are not a place name"],
    ["Which city has the worst air quality index?", "a question whose answer is not a place in the text"],
    ["What is the air quality in the worst city?", "a superlative with no name in it, so no place is invented"],
    ["Air quality in Delhi or is it worse in Cairo?", "a question word inside the candidate"],
  ])("reads no place from %j (%s)", text => {
    expect(derivePlaceFromText(text)).toBeNull();
  });

  it("geocodes a place name to the provider's rank-1 row and discloses the selection", async () => {
    stubSources();
    const place = await geocodePlace("Delhi");
    expect(place.name).toBe("Delhi");
    expect(place.country).toBe("India");
    expect(place.latitude).toBeCloseTo(28.65195, 4);
    expect(place.longitude).toBeCloseTo(77.23149, 4);
    expect(String(place.selection)).toMatch(/rank 1/);
    expect(place.geocoder_url).toContain("geocoding-api.open-meteo.com");
    // The hash must be over the body the geocoder returned, not over the name: assert the fixture's own sha256, so a
    // mutant that hashes the query string dies here instead of passing on a length check.
    expect(place.geocoder_body_sha256).toBe("4c285d0b4b3b30195f0b90623a6c16b5b35af807fb292beaa4dba5cf13332ccd");
  });

  it("a name the geocoder cannot bind is a named refusal, not a guessed coordinate", async () => {
    stubSources({ geocode: JSON.stringify({ generationtime_ms: 0.1 }) });
    await expect(geocodePlace("Xyzzyville")).rejects.toMatchObject({ status: 422, code: "PLACE_NOT_FOUND" });
  });

  it("answers a city question with a measured AQI for the geocoded place", async () => {
    const calls = stubSources();
    const out: any = await handleAirQuality({ location: "What is the current air quality index in Delhi?" });
    expect(out.aqi).toBe(165);
    expect(out.aqi_scale).toBe("US EPA");
    expect(out.acceptable).toBe(false);
    expect(out.resolved_place.name).toBe("Delhi");
    expect(out.location_scope).toMatch(/geocoded/);
    expect(out.requested_latitude).toBeCloseTo(28.65195, 4);
    expect(String(out.answer)).toContain("Delhi");
    expect(String(out.answer)).toContain("modelled current conditions");
    expect(calls.some(u => u.includes("geocoding-api"))).toBe(true);
    expect(calls.some(u => u.includes("air-quality-api"))).toBe(true);
  });

  it("answers a bare place name the same way", async () => {
    stubSources();
    const out: any = await handleAirQuality({ query: "Delhi" });
    expect(out.aqi).toBe(165);
    expect(out.resolved_place.queried).toBe("Delhi");
  });

  it("leaves explicit coordinates alone: no geocoder call, same fields as before", async () => {
    const cairo = readFileSync(join(__dirname, "fixtures/air-quality/open-meteo-cairo-current.json"), "utf8");
    vi.mocked(Date.now).mockReturnValue(Date.parse((JSON.parse(cairo).current.time as string) + "Z") + 30 * 60_000);
    const calls = stubSources({ aqi: cairo });
    const out: any = await handleAirQuality({ lat: "30.0444", lon: "31.2357" });
    expect(out.aqi).toBe(75);
    expect(out.resolved_place).toBeNull();
    expect(out.location_scope).toMatch(/not geocoded/);
    expect(calls.some(u => u.includes("geocoding-api"))).toBe(false);
  });

  it("refuses one coordinate without the other, and says what to send instead", async () => {
    await expect(handleAirQuality({ lat: "30" })).rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
    await expect(handleAirQuality({ lon: "31" })).rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
  });

  it("still refuses a request that names neither coordinates nor a place", async () => {
    await expect(handleAirQuality({})).rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
    await expect(handleAirQuality({ location: "What is the air quality like?" }))
      .rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
  });

  it("GET /v1/air-quality accepts the question text the node sends", async () => {
    const app = buildServer();
    try {
      stubSources();
      const res = await app.inject({
        method: "GET",
        url: "/v1/air-quality?" + new URLSearchParams({ location: "What is the current air quality index in Delhi?" }).toString(),
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { aqi: number; resolved_place: { name: string } };
      expect(body.aqi).toBe(165);
      expect(body.resolved_place.name).toBe("Delhi");
    } finally { await app.close(); }
  });

  it("GET /v1/air-quality accepts a bare place name", async () => {
    const app = buildServer();
    try {
      stubSources();
      const res = await app.inject({ method: "GET", url: "/v1/air-quality?location=Delhi" });
      expect(res.statusCode).toBe(200);
    } finally { await app.close(); }
  });
});
