// The date rule used to refuse anything at or after today before contacting a source. That was a rule we invented:
// the archive holds today, and a future day inside the forecast window is answerable as a forecast. These tests pin
// the three routings and the claim each answer makes - one number, one claim, and never a forecast called an
// observation.
import { readFileSync } from "node:fs";
import { it, expect, vi, afterEach } from "vitest";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
import { createWiredWeatherHandlers } from "../src/handlers/weatherWired";
import { answerDiagnostics } from "../src/core/answerClass";
import { resetArchiveCacheForTests } from "../src/handlers/nasaPowerArchive";
import { recordRequestCompletion } from "../src/core/requestMetrics";

const raw = readFileSync("tests/fixtures/weather-archive/cairo-era5.json", "utf8");
const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); vi.useRealTimers(); resetArchiveCacheForTests(); });

/** Both sources stubbed at fetch level, so the real source readers run. The archive and the forecast each answer a
 * single-day body for the date asked; every URL is recorded so a test can prove which source was contacted. */
function setup() {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (u: unknown, init?: { body?: string }) => {
    const url = String(u);
    calls.push(url);
    if (url.includes("ncei")) return new Response("[]");
    const body = JSON.parse(raw);
    const asked = new URL(url).searchParams.get("start_date")!;
    body.daily.time = [asked];
    if (url.includes("/v1/forecast")) { body.daily.temperature_2m_max = [9.9]; body.daily.temperature_2m_min = [5.4]; }
    void init;
    return new Response(JSON.stringify(body));
  }));
  return calls;
}

it("a today-dated ask is answered from the archive and says the day is still in progress", async () => {
  const calls = setup();
  const out = await createWiredWeatherHandlers().past({ location: "Cairo", date: day(0) }) as Record<string, unknown>;
  expect(out.status).toBe("verified");
  expect(out.receipt).toBeTruthy();
  expect(out.day_in_progress).toBe(true);
  expect(String(out.answer)).toContain("The day is still in progress at this place, so this is the current value from the archive for it and it can change as the day completes.");
  expect(String(out.answer)).toContain("high so far");
  expect(String(out.answer)).toContain("archive best-match series");
  // The forecast is never consulted for a day the archive owns, and its number never appears beside the archive's.
  expect(calls.some((u) => u.includes("/v1/forecast"))).toBe(false);
  expect(String(out.answer)).not.toContain("forecast high");
});

it("a day inside the forecast window is answered as a forecast and never described as an observation", async () => {
  const calls = setup();
  const out = await createWiredWeatherHandlers().past({ location: "Cairo", date: day(3) }) as Record<string, unknown>;
  expect(out.status).toBe("verified");
  expect(out.source_method).toBe("open_meteo_forecast_daily");
  expect(out.claim).toBe("forecast, not an observation");
  expect(String(out.answer)).toContain("forecast high 9.9 C");
  expect(String(out.answer)).toContain("This is a forecast, not an observation and not a measured station record.");
  // Absence, not just presence: no observation language may ride along with a forecast.
  expect(String(out.answer)).not.toContain("Recorded at");
  expect(String(out.answer)).not.toContain("archive best-match series");
  expect(String(out.answer)).not.toContain("reanalysis");
  expect(String(out.answer)).not.toContain("The day is still in progress");
  // A forecast has not happened yet, so the archive's "not when the weather happened" caveat does not belong here.
  expect(String(out.answer)).not.toContain("not when the weather happened");
  expect(String(out.answer)).toContain("when we fetched the forecast, not the day it describes");
  // The archive is never asked for a day it cannot serve.
  expect(calls.some((u) => u.includes("archive-api"))).toBe(false);
});

it("a day past the forecast horizon is answered honestly, with the horizon named and no receipt", async () => {
  const calls = setup();
  const out = await createWiredWeatherHandlers().past({ location: "Cairo", date: day(30) }) as Record<string, unknown>;
  expect(out.reason_code).toBe("DATE_BEYOND_FORECAST");
  expect(out.receipt_stored).toBe(false);
  // The limitation answer carries an UNSTORED receipt marker, never a receipt id: nothing was measured.
  expect((out.receipt as { receipt_id?: string } | undefined)?.receipt_id).toBeUndefined();
  expect(String(out.answer)).toContain("the forecast reaches 15 days ahead");
  expect(String(out.answer)).toContain("no receipt was written for this answer");
  expect(calls).toHaveLength(0);
  // The body of an unmeasured answer keeps exactly the fields it had: this change adds no field to it.
  expect(Object.keys(out).sort()).toEqual(["answer", "checked_at", "condition", "confidence", "data_status", "date", "location", "measured", "precipitation_mm", "reason", "reason_code", "receipt", "receipt_stored", "source", "status", "summary", "temp_max_c", "temp_min_c", "verdict"]);
});

it("decides 'today' on the place's calendar, not UTC's", async () => {
  // 23:30Z on the 15th is already 01:30 on the 16th in Cairo. The reviewer's frozen-clock case: Cairo's yesterday
  // (2026-12-15) must NOT claim to be in progress, and Cairo's today (2026-12-16) must - even though UTC still says
  // the 15th. The number is right for the date asked; the claim has to follow the place.
  vi.useFakeTimers(); vi.setSystemTime("2026-12-15T23:30:00Z");
  vi.stubGlobal("fetch", vi.fn(async (u: unknown) => {
    const url = String(u);
    if (url.includes("ncei")) return new Response("[]");
    const body = JSON.parse(raw);
    body.daily.time = [new URL(url).searchParams.get("start_date")!];
    body.timezone = "Africa/Cairo"; body.utc_offset_seconds = 7200;
    return new Response(JSON.stringify(body));
  }));
  try {
    const yesterday = await createWiredWeatherHandlers().past({ location: "Cairo", date: "2026-12-15" }) as Record<string, unknown>;
    expect(yesterday.day_in_progress).toBeUndefined();
    expect(String(yesterday.answer)).not.toContain("still in progress");
    expect(String(yesterday.answer)).not.toContain("so far");
    const localToday = await createWiredWeatherHandlers().past({ location: "Cairo", date: "2026-12-16" }) as Record<string, unknown>;
    expect(localToday.day_in_progress).toBe(true);
    expect(String(localToday.answer)).toContain("This day is today at this place, so the forecast covers a day still in progress");
    // The archive has no coverage for this date, so the local today is answered by the forecast. A prediction for a
    // day in progress is still a prediction for the whole day: it carries no "so far" and the in-progress sentence
    // carries the caveat instead.
    expect(String(localToday.answer)).toContain("forecast high");
    expect(String(localToday.answer)).not.toContain("so far");
  } finally { vi.useRealTimers(); }
});

it("the answer states the weather and the source, not how we build the answer", async () => {
  setup();
  const out = await createWiredWeatherHandlers().past({ location: "Cairo", date: day(0) }) as Record<string, unknown>;
  const answer = String(out.answer);
  // Engineering rules belong in the code, not in a scored answer: our best-scoring intent carries one sentence with
  // the number, the source and the read time, and this answer should carry no more policy than that.
  for (const phrase of [
    "Single named source only",
    "A fallback read names its substitution",
    "No condition is inferred from extrema or precipitation",
  ]) expect(answer).not.toContain(phrase);
  // What must survive: value, source with the claim type, then the day note. (The condition sentence depends on the
  // fixture carrying a weather_code and is pinned in weather-archive-condition.test.ts.)
  expect(answer.startsWith(`Cairo, ${day(0)}: high `)).toBe(true);
  expect(answer).toContain("not a measured station record");
  expect(answer).toContain("The day is still in progress");
});

it("the unmeasured completion line carries the reason_code, and the answer is unchanged by it", () => {
  const payload = { reason_code: "DATE_BEYOND_FORECAST", receipt_stored: false, answer: "No weather was measured" };
  const before = JSON.stringify(payload);
  expect(answerDiagnostics("WEATHER_FORECAST_VERIFY_GENERAL", payload).reasonCode).toBe("DATE_BEYOND_FORECAST");
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  recordRequestCompletion("/v1/weather-history", 200, 12, { query: { location: "Cairo", date: "2027-01-14" }, ...answerDiagnostics("WEATHER_FORECAST_VERIFY_GENERAL", payload) });
  const line = JSON.parse(log.mock.calls[log.mock.calls.length - 1][0] as string);
  expect(line.reason_code).toBe("DATE_BEYOND_FORECAST");
  expect(JSON.stringify(payload)).toBe(before);
  log.mockRestore();
});
