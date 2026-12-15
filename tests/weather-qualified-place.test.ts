import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/weather-qualified-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { resetForecastSourcesForTests(); vi.unstubAllGlobals(); vi.useRealTimers(); });
import { resetForecastSourcesForTests } from "../src/handlers/forecastSourceCache";
import { handleWeatherForecast, qualifierConfirms } from "../src/handlers/weatherForecast";

const FX = join(__dirname, "fixtures/weather-forecast");
const GEO_ISTANBUL = readFileSync(join(FX, "geocode-istanbul.json"), "utf8");
const GEO_NOMATCH = readFileSync(join(FX, "geocode-nomatch.json"), "utf8");
const GEO_PARIS = readFileSync(join(FX, "geocode-paris.json"), "utf8");
const FC = readFileSync(join(FX, "forecast-cairo.json"), "utf8");
const FROZEN_UTC = "2026-11-23T10:00:00Z";

// Real geocoder body for Istanbul, retrieved 2026-12-13: the provider names the country
// "Republic of Türkiye", which is why an exact country-string match could never work.
function stub(): string[] {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    seen.push(u);
    if (u.includes("geocoding-api.open-meteo.com")) {
      // The provider answers the literal "Istanbul, Türkiye" string with nothing, which is the live failure;
      // the bare place name answers normally.
      if (/name=Paris&/i.test(u)) return new Response(GEO_PARIS, { status: 200 });
      return new Response(/name=Istanbul&/i.test(u) ? GEO_ISTANBUL : GEO_NOMATCH, { status: 200 });
    }
    if (u.includes("api.open-meteo.com")) return new Response(FC, { status: 200 });
    throw new Error(`unexpected fetch ${u}`);
  });
  return seen;
}
beforeEach(() => vi.useFakeTimers({ now: new Date(FROZEN_UTC).getTime() }));

describe("a city qualified by its country still resolves", () => {
  it("qualified with the endonym Türkiye answers for Istanbul instead of refusing", async () => {
    const seen = stub();
    const out: any = await handleWeatherForecast({ location: "Istanbul, Türkiye" });
    expect(out.location).toContain("Istanbul");
    expect((out.limitations as string[]).join(" ")).toContain("Türkiye");
    expect((out.limitations as string[]).join(" ")).toContain("confirmed against");
    expect(seen.some((u) => /name=Istanbul&/i.test(u))).toBe(true);
  });

  it("qualified with the exonym Turkey answers the same place", async () => {
    stub();
    const out: any = await handleWeatherForecast({ location: "Istanbul, Turkey" });
    expect(out.location).toContain("Istanbul");
    expect((out.limitations as string[]).join(" ")).toContain("confirmed against");
  });

  it("a plain name is unchanged", async () => {
    stub();
    const out: any = await handleWeatherForecast({ location: "Istanbul" });
    expect(out.location).toContain("Istanbul");
    expect(out.temp_max_c).toBeTypeOf("number");
  });

  it("a qualifier that no hit confirms refuses instead of answering another country's city", async () => {
    stub();
    await expect(handleWeatherForecast({ location: "Istanbul, Atlantis" })).rejects.toMatchObject({ code: "PLACE_NOT_FOUND" });
  });

  it("Paris, United States resolves Paris, Texas, never the France rank 1", async () => {
    stub();
    const out: any = await handleWeatherForecast({ location: "Paris, United States" });
    expect(out.location).toContain("Paris");
    expect(out.location).toContain("United States");
    expect(out.location).not.toContain("France");
    expect((out.limitations as string[]).join(" ")).toContain("confirmed against");
  });

  it("confirms a country, region or admin area without an exact string match", () => {
    const istanbul = { country: "Republic of Türkiye", country_code: "TR", admin1: "Istanbul" };
    expect(qualifierConfirms("Türkiye", istanbul)).toBe(true);
    expect(qualifierConfirms("Turkey", istanbul)).toBe(true);
    expect(qualifierConfirms("turkiye", istanbul)).toBe(true);
    expect(qualifierConfirms("TR", istanbul)).toBe(true);
    expect(qualifierConfirms("Istanbul", istanbul)).toBe(true);
    expect(qualifierConfirms("Atlantis", istanbul)).toBe(false);
    expect(qualifierConfirms("", istanbul)).toBe(false);
  });
});

describe("exonym against endonym survives the fold", () => {
  // The regression this pins: the alias table is keyed by foldPlace's output, and a change to the fold turned
  // "Côte d'Ivoire" from "cote d ivoire" into "cote divoire", so the pair stopped matching and Ivory Coast no
  // longer confirmed against Côte d'Ivoire. Both spellings are keys now, and this test names the pair so a future
  // fold change fails here instead of silently losing a country.
  it.each([
    ["Ivory Coast", "Côte d'Ivoire"],
    ["Côte d'Ivoire", "Ivory Coast"],
    ["ivory coast", "COTE D'IVOIRE"],
    ["Cote d'Ivoire", "Côte d'Ivoire"],
  ])("%s confirms against %s", (qualifier, country) => {
    expect(qualifierConfirms(qualifier, { country })).toBe(true);
  });
  it("still refuses a different country", () => {
    expect(qualifierConfirms("Ivory Coast", { country: "Ghana" })).toBe(false);
  });
});
