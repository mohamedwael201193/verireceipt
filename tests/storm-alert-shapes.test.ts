import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/storm-shapes-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleStormAlert, normalizeCoords, parseLocation } from "../src/handlers/stormAlert";
const S = (r: string) => `No value was measured: ${r}. No result is claimed, and no receipt was written for this answer.`;
const NOTHING = { location: null, risk_score: null, risk_level: null, window_hours: null, window: null, peak_gust_kmh: null, precipitation_mm: null, forecast_status: null, nws_status: null, alerts: null, measured: false, verdict: "unverified", confidence: 0 };
const down = () => vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
describe("STORM_ALERT answers 200 with nothing measured", () => {
  it.each([
    [{}, "MISSING_LOCATION", "no location was supplied, so no storm risk was measured; send a place name or lat,lon"],
    [{ location: "91,0" }, "UNREADABLE_LOCATION", "the location could not be read as a place name or as latitude,longitude, so no storm risk was measured"],
    [{ location: "27.3,-97.2", window_hours: "500" }, "UNREADABLE_WINDOW", "window_hours is not a whole number from 1 to 240, so no storm risk was measured"],
    [{ location: "27.3,-97.2", window_hours: "soon" }, "UNREADABLE_WINDOW", "window_hours is not a whole number from 1 to 240, so no storm risk was measured"],
    [{ location: "27.3,-97.2" }, "STORM_SOURCES_UNAVAILABLE", "neither the forecast nor the NWS alert source could be read, so no storm risk was measured"],
    [{ location: "Springfield" }, "GEOCODER_UNAVAILABLE", "the geocoder could not be read for that location, so no storm risk was measured"],
  ])("%j", async (q, code, reason) => {
    down();
    const out = await handleStormAlert(q as any);
    expect(out.answer).toBe(S(reason));
    expect(out).toMatchObject({ ...NOTHING, reason_code: code });
  });
  it("an unknown place", async () => {
    vi.stubGlobal("fetch", async () => new Response('{"results":[]}'));
    const out = await handleStormAlert({ location: "Zzqx Nowhere" });
    expect(out.answer).toBe(S("the geocoder returned no place for that location, so no storm risk was measured; a place name with its country, or lat,lon, may resolve"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "PLACE_NOT_FOUND" });
  });
});
describe("STORM_ALERT reads the coordinate spellings callers send", () => {
  it.each(["27.345,-97.225", "27.345 -97.225", "27.345; -97.225", "(27.345, -97.225)", " 27.345 ,  -97.225 "])("%j", (t) => {
    expect(normalizeCoords(t)).toBe("27.345,-97.225");
  });
  it("whitespace coordinates never reach the geocoder", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (u: unknown) => { urls.push(String(u)); return new Response("", { status: 503 }); });
    await handleStormAlert({ location: "27.345 -97.225" });
    expect(urls.some((u) => u.includes("geocoding-api"))).toBe(false);
    expect(urls.some((u) => u.includes("points/27.345,-97.225"))).toBe(true);
  });
  it("names and out-of-shape text are left as typed", () => {
    for (const t of ["Cairo 2024", "Paris, France", "27.3,-97.2,5", "1 2 3", "27.345-97.225"]) expect(normalizeCoords(t)).toBe(t);
  });
});

describe("a coordinate pair needs a separator", () => {
  it("\"27.345-97.225\" is a place name, never a pair", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown) => {
      seen.push(String(url));
      return new Response('{"results":[]}', { status: 200 });
    });
    const out = await handleStormAlert({ location: "27.345-97.225" });
    expect(out.reason_code).toBe("PLACE_NOT_FOUND");
    expect(seen.some((u) => u.includes("geocoding-api"))).toBe(true);
    expect(seen.some((u) => u.includes("27.345%2C-97.225"))).toBe(false);
  });

  it("parseLocation pins the normalisation it depends on", () => {
    expect(parseLocation("27.345,-97.225")).toEqual({ lat: 27.345, lon: -97.225 });
    expect(parseLocation("27.345 -97.225")).toEqual({ lat: 27.345, lon: -97.225 });
    expect(parseLocation("27.345; -97.225")).toEqual({ lat: 27.345, lon: -97.225 });
    expect(parseLocation("(27.345, -97.225)")).toEqual({ lat: 27.345, lon: -97.225 });
    expect(parseLocation(" 27.345 -97.225 ")).toEqual({ lat: 27.345, lon: -97.225 });
    for (const bad of ["27.345-97.225", "Cairo", "27.345,-97.225,5"]) {
      expect(() => parseLocation(bad)).toThrow(/lat,lon/);
    }
  });
});

describe("an unexpected fault is logged as a closed label and answered", () => {
  it("no input, no digits, and still 200 with nothing measured", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hostile = { get location(): string { throw new TypeError("boom 4242424242424242"); } } as unknown as Record<string, string | undefined>;
    const out = await handleStormAlert(hostile);
    expect(out.reason_code).toBe("STORM_UNAVAILABLE");
    expect(out.answer).toBe(S("the storm read could not be completed, so no storm risk was measured"));
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.map((l) => JSON.parse(l))).toContainEqual({ event: "storm_alert_internal_fault", code: "unexpected" });
    expect(lines.join("")).not.toMatch(/4242|boom/);
    warn.mockRestore();
  });
});
