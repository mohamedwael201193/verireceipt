// The archive reports a daily weather code on the same read as the extrema; the condition served for a past day is
// that stated code, never an inference from temperature or precipitation. A day the source gives no usable code for
// keeps the disclosed "not reported" text rather than a guessed condition.
//
// Carried from the weather agent's tests/weather-archive-condition.test.ts. Two of its cases assert the shortened
// answer sentence that came with the prose trim; this commit deliberately leaves the answer prose alone, so those two
// are not carried here and no assertion about the answer text is weakened to stand in for them.
import { readFileSync } from "node:fs";
import { it, expect, vi, afterEach } from "vitest";
import { resetArchiveCacheForTests } from "../src/handlers/nasaPowerArchive";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
import { createWiredWeatherHandlers } from "../src/handlers/weatherWired";
import { dayCondition } from "../src/handlers/openMeteoArchive";
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); vi.useRealTimers(); resetArchiveCacheForTests(); });
const DATE = "2026-11-15";
const fx = (n: string) => readFileSync(`tests/fixtures/weather-archive/unbound/${n}.json`, "utf8");
const NOT_REPORTED = "not reported by this daily extrema/precipitation source";

function stub(archive: (url: URL) => string) {
  const seen: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (u: unknown) => {
    const url = new URL(String(u));
    if (url.hostname.startsWith("geocoding-api")) return new Response(fx("tokyo-geocode"));
    if (url.hostname.includes("ncei")) return new Response("[]");
    if (url.hostname.startsWith("archive-api")) { seen.push(url.search); return new Response(archive(url)); }
    throw new Error("unexpected host " + url.hostname);
  }));
  return seen;
}
const body = (code?: number | null) => {
  const d = JSON.parse(fx(`tokyo-archive-${DATE}`));
  d.latitude = 35.6895; d.longitude = 139.6917;
  if (code === undefined) { delete d.daily.weather_code; delete d.daily_units.weather_code; }
  else { d.daily.weather_code = [code]; d.daily_units.weather_code = "wmo code"; }
  return JSON.stringify(d);
};

it("asks the archive for the day's weather code alongside the extrema", async () => {
  const seen = stub(() => body(51));
  await createWiredWeatherHandlers().past({ location: "Tokyo", date: DATE });
  expect(decodeURIComponent(seen[0])).toContain("weather_code");
});

it("serves the source's own daily weather code as the condition, and says where it came from", async () => {
  stub(() => body(51));
  const out: any = await createWiredWeatherHandlers().past({ location: "Tokyo", date: DATE });
  expect(out.condition).toBe("light drizzle");
  expect(out.answer).toContain("Condition: light drizzle");
  expect(out.answer).toContain("own daily weather code");
});

it("leads with the numbers, names the day convention, and stays a sentence", async () => {
  stub(() => body(51));
  const out: any = await createWiredWeatherHandlers().past({ location: "Tokyo", date: DATE });
  const answer: string = out.answer;
  expect(answer.startsWith(`Tokyo, ${DATE}: high `)).toBe(true);
  expect(answer).toContain("low ");
  expect(answer).toContain("mm precipitation");
  expect(answer).toContain("Source: Open-Meteo archive best-match series");
  expect(answer).toContain("for the place-local calendar day");
  expect(answer).toContain("not a measured station record");
  // Folded into the source clause rather than standing as its own sentence: same claim, less padding.
  expect(answer).toContain("source time is retrieval freshness, not when the weather happened");
  expect(answer.length).toBeLessThan(550);
});

it("keeps the disclosed not-reported text when the source sends no code, and invents none", async () => {
  stub(() => body(undefined));
  const out: any = await createWiredWeatherHandlers().past({ location: "Tokyo", date: DATE });
  expect(out.condition).toBe(NOT_REPORTED);
  expect(out.answer).not.toContain("Condition:");
});

it("never describes a code it does not know", async () => {
  stub(() => body(42));
  const out: any = await createWiredWeatherHandlers().past({ location: "Tokyo", date: DATE });
  expect(out.condition).toBe(NOT_REPORTED);
});

it("reads a code only from a body that declares the wmo code unit", () => {
  expect(dayCondition({ daily_units: { weather_code: "wmo code" }, daily: { weather_code: [3] } })).toBe("overcast");
  expect(dayCondition({ daily_units: {}, daily: { weather_code: [3] } })).toBeUndefined();
  expect(dayCondition({ daily_units: { weather_code: "wmo code" }, daily: { weather_code: [null] } })).toBeUndefined();
  expect(dayCondition({ daily_units: { weather_code: "wmo code" }, daily: { weather_code: [3.5] } })).toBeUndefined();
});
