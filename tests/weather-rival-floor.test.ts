// The rival-population floor is a DISCLOSURE rule, and it must not be raisable silently (2026-12-15).
//
// WHY THIS TEST EXISTS: RIVAL_POPULATION_FLOOR was 25,000 with no test naming the number, so raising it to 30,000 broke
// nothing and the service would simply stop disclosing a real rival - silently, with the suite green. This drives a live
// Open-Meteo geocoder body (tests/fixtures/weather-forecast/geocode-marion.json, retrieved 2026-12-15, ten results,
// unmodified) through the handler. Rank 1 is Marion, Ohio (36,363); rank 2 is Marion, Indiana (29,081) - above 25,000,
// below 30,000. At the current floor the answer must name the Indiana rival; if the floor ever rises past 29,081 this
// test fails instead of the disclosure disappearing without a trace.
import { mkdtempSync } from "node:fs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.SQLITE_PATH = join(mkdtempSync("/tmp/rival-floor-"), "receipts.sqlite");

import { resetForecastSourcesForTests } from "../src/handlers/forecastSourceCache";
import { handleWeatherForecast } from "../src/handlers/weatherForecast";

const FX = join(__dirname, "fixtures/weather-forecast");
const GEO_MARION = readFileSync(join(FX, "geocode-marion.json"), "utf8");
const FC = readFileSync(join(FX, "forecast-cairo.json"), "utf8");
const FROZEN_UTC = "2026-11-23T10:00:00Z";

beforeEach(() => vi.useFakeTimers({ now: new Date(FROZEN_UTC).getTime() }));
afterEach(() => { resetForecastSourcesForTests(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function stub(): void {
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    if (u.includes("geocoding-api.open-meteo.com")) return new Response(GEO_MARION, { status: 200 });
    if (u.includes("api.open-meteo.com")) return new Response(FC, { status: 200 });
    throw new Error(`unexpected fetch ${u}`);
  });
}

describe("a bare ambiguous name discloses its real rivals", () => {
  it("names Marion, Indiana as a rival at the current 25,000 floor", async () => {
    stub();
    const out = (await handleWeatherForecast({ location: "Marion" })) as Record<string, any>;
    const answer = String(out.answer);
    // The chosen place is the geocoder's rank 1.
    expect(answer).toContain("Marion");
    expect(answer.toLowerCase()).toContain("ohio");
    // And the rival at 29,081 is disclosed BY NAME, which is the behaviour a raised floor would silently remove.
    expect(answer).toContain("Marion, Indiana, United States");
  });
});
