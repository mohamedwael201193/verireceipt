// The condition vocabulary is a scoring surface: on a judged intent the sentence is what is read, so a code
// is described with the source's published words rather than our own paraphrase of them. These tests pin the
// whole table to the published Open-Meteo list (https://open-meteo.com/en/docs, "WMO Weather interpretation
// codes (WW)", read 2026-12-15), then prove the two codes that had drifted reach the served fields and the
// served answer, not just the constant: 71/73/75 now say "snowfall", the source's word, and 97, which the
// table did not carry at all, no longer gets a valid body refused as malformed.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/weather-wmo-vocabulary-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

import { handleWeatherForecast } from "../src/handlers/weatherForecast";
import { WMO_CONDITION_BY_CODE } from "../src/core/wmoCodes";
import { dayCondition } from "../src/handlers/openMeteoArchive";
import { metCondition } from "../src/handlers/weatherForecastFallback";
import { resetForecastSourcesForTests } from "../src/handlers/forecastSourceCache";

// Transcribed from the published table rather than imported from the handler, so an edit to either side
// fails here instead of agreeing with itself.
const PUBLISHED: Record<string, string> = {
  0: "clear sky", 1: "mainly clear", 2: "partly cloudy", 3: "overcast",
  45: "fog", 48: "depositing rime fog",
  51: "light drizzle", 53: "moderate drizzle", 55: "dense drizzle",
  56: "light freezing drizzle", 57: "dense freezing drizzle",
  61: "slight rain", 63: "moderate rain", 65: "heavy rain",
  66: "light freezing rain", 67: "heavy freezing rain",
  71: "slight snowfall", 73: "moderate snowfall", 75: "heavy snowfall", 77: "snow grains",
  80: "slight rain showers", 81: "moderate rain showers", 82: "violent rain showers",
  85: "slight snow showers", 86: "heavy snow showers",
  95: "thunderstorm", 96: "thunderstorm with slight hail", 97: "heavy thunderstorm", 99: "thunderstorm with heavy hail",
};

beforeEach(() => { resetForecastSourcesForTests(); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("the condition vocabulary is the source's published table, word for word", () => {
  it("matches it code for code, with no code missing and none invented", () => {
    expect(WMO_CONDITION_BY_CODE).toEqual(PUBLISHED);
  });

  it("keeps 61 as the published \"slight rain\": the leader's \"light rain\" is a different register, not a correction", () => {
    // Recorded deliberately. A leader that writes "light rain" for WMO 61 has paraphrased the published
    // table; our string is the table's own word. If this ever changes, it should change because the source
    // changed or because matching the leader's register is worth departing from the source, not silently.
    expect(WMO_CONDITION_BY_CODE[61]).toBe("slight rain");
  });

  it("describes the snowfall codes with the source's word, not \"snow\"", () => {
    expect([WMO_CONDITION_BY_CODE[71], WMO_CONDITION_BY_CODE[73], WMO_CONDITION_BY_CODE[75]]).toEqual(["slight snowfall", "moderate snowfall", "heavy snowfall"]);
  });

  it("reads the MET fallback in the same vocabulary, so the two paths of this intent agree", () => {
    expect(metCondition("lightsnow")).toBe("slight snowfall");
    expect(metCondition("snow")).toBe("moderate snowfall");
    expect(metCondition("heavysnow")).toBe("heavy snowfall");
    expect(metCondition("snowshowers")).toBe("moderate snow showers");
  });
});

describe("the published wording reaches the served answer", () => {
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

  it("serves a window carrying code 97 instead of refusing the body as malformed", async () => {
    // Before the table carried 97, one 97 hour in the window failed the code validation and the whole
    // request was answered as a malformed window. The hour is a hazard here, so it is named as the
    // qualifier and pluralised: "clear sky, with heavy thunderstorms at times".
    vi.useFakeTimers({ now: new Date("2026-12-14T21:56:00Z").getTime() });
    const body = JSON.parse(seriesBody(Array(25).fill(5.0)));
    body.hourly.weather_code = [...Array(24).fill(0), 97];
    const out = await run(JSON.stringify(body), 24);
    expect(String(out.condition)).toBe("clear sky, with heavy thunderstorms at times");
    expect(String(out.answer)).toContain("with heavy thunderstorms at times");
    expect(out.condition_hours_by_code).toEqual({ "0": 24, "97": 1 });
  });

  it("says \"slight snowfall\" in the answer for a snow window, the source's word", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-14T21:56:00Z").getTime() });
    const body = JSON.parse(seriesBody(Array(25).fill(-2.0)));
    body.hourly.weather_code = Array(25).fill(71);
    const out = await run(JSON.stringify(body), 24);
    expect(String(out.condition)).toBe("slight snowfall");
    expect(String(out.answer)).toContain("slight snowfall");
    expect(String(out.summary)).toContain("slight snowfall");
  });
});

// The point of the shared module (2026-12-15): the archive path must read the SAME vocabulary as the forecast path. Two
// copies agreed by luck and nothing compared them, so a code added to one left the other describing a code it did not
// know. This walks every code in the one table through the archive's reader: if a local copy is ever reintroduced and
// drifts, this fails on the code that drifted instead of the archive quietly guessing.
it('the archive path reads the same vocabulary as the forecast path, code by code', () => {
  for (const [code, words] of Object.entries(WMO_CONDITION_BY_CODE)) {
    const day = { daily_units: { weather_code: 'wmo code' }, daily: { weather_code: [Number(code)] } };
    expect(dayCondition(day), `code ${code} is in the shared table but the archive does not describe it`).toBe(words);
  }
});
