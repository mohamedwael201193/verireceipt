// ROUTE_ETA: a code-shaped token is answered from the bundled airport code table, never geocoded as a city name, and the
// verdict is a function of how each side settled rather than a constant (2026-12-07).
import { beforeEach, afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/route-eta-airport-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { resetRouteGeocoderForTests } from "../src/handlers/routeGeocoder";
beforeEach(() => resetRouteGeocoderForTests());
import { handleRouteEta } from "../src/handlers/routeEta";
import { AIRPORT_CODES, AIRPORT_TABLE_SOURCE } from "../src/data/airportCodes";

const BUR = AIRPORT_CODES.BUR, LAX = AIRPORT_CODES.LAX, IST = AIRPORT_CODES.IST;

/** OSRM body that echoes the requested waypoints, so the endpoint-verification step sees the coordinates it asked for. */
function osrmFrom(url: string): string {
  const m = /driving\/([-\d.]+),([-\d.]+);([-\d.]+),([-\d.]+)/.exec(url);
  if (!m) throw new Error(`unexpected osrm url ${url}`);
  const [olon, olat, dlon, dlat] = m.slice(1).map(Number);
  return JSON.stringify({
    code: "Ok",
    routes: [{ duration: 3600, distance: 50000 }],
    waypoints: [{ location: [olon, olat], distance: 0.1 }, { location: [dlon, dlat], distance: 0.2 }],
  });
}

type GeoRow = { name: string; latitude: number; longitude: number; country?: string; country_code?: string; admin1?: string; feature_code?: string; population?: number };
/** Stub every host this answer can reach. `geo` is what the city geocoder answers; "down" makes it fail. */
function stub(geo: GeoRow[] | "down" | ((url: string) => GeoRow[] | "down"), opts: { track?: string[] } = {}): void {
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    opts.track?.push(u);
    if (u.startsWith("https://geocoding-api.open-meteo.com/")) {
      const answer = typeof geo === "function" ? geo(u) : geo;
      if (answer === "down") throw new Error("geocoder down");
      return new Response(JSON.stringify({ results: answer }), { status: 200 });
    }
    if (u.startsWith("https://photon.komoot.io/")) return new Response(JSON.stringify({ features: [] }), { status: 200 });
    if (u.startsWith("https://nominatim.openstreetmap.org/")) return new Response("[]", { status: 200 });
    if (u.startsWith("https://router.project-osrm.org/")) return new Response(osrmFrom(u), { status: 200 });
    throw new Error(`unexpected fetch ${u}`);
  });
}

const bursa: GeoRow = { name: "Bursa", latitude: 40.19559, longitude: 29.06013, country: "Türkiye", country_code: "TR", feature_code: "PPL", population: 3101833 };

describe("a code-shaped endpoint is answered from the bundled table", () => {
  it("BUR next to LAX routes from the Burbank airport coordinate, not from the city the geocoder returns", async () => {
    stub([bursa]);
    const r: any = await handleRouteEta({ origin: "BUR", destination: "LAX" });
    // The table's own coordinate, not Bursa: 3,000 km from the point that was routed.
    expect(r.origin).toBe(`${BUR.lat},${BUR.lon}`);
    expect(r.destination).toBe(`${LAX.lat},${LAX.lon}`);
    expect(r.duration).toBe(3600);
    expect(String(r.answer_detail)).toContain('read "BUR" as the IATA code BUR');
    expect(String(r.answer_detail)).toContain(AIRPORT_TABLE_SOURCE.name);
    // The geocoder's row for the same token is recorded as a disagreement, with its distance, and never used as the point.
    const codes = r.airport_codes;
    expect(codes[0].code).toBe("BUR");
    expect(codes[0].geocoder.status).toBe("read");
    expect(codes[0].geocoder.distance_km).toBeGreaterThan(1000);
    expect(codes[0].geocoder.disagrees).toBe(true);
    // The geocoder is wrong about the code, so its row never downgrades the answer: the table decides, and the
    // disagreement stays disclosed.
    expect(r.endpoint_settlement.verdict).toBe("verified");
    expect(r.verdict).toBe("verified");
    expect(String(r.answer_detail)).not.toContain("the sources disagree");
  });

  it("BUR next to IST takes both airports' own coordinates and is verified when the geocoder did not answer", async () => {
    stub("down");
    const r: any = await handleRouteEta({ origin: "BUR", destination: "IST" });
    expect(r.origin).toBe(`${BUR.lat},${BUR.lon}`);
    expect(r.destination).toBe(`${IST.lat},${IST.lon}`);
    expect(r.endpoint_settlement.origin).toBe("table_code");
    expect(r.endpoint_settlement.destination).toBe("table_code");
    expect(r.verdict).toBe("verified");
    expect(r.confidence).toBe(0.7);
    expect(r.airport_codes[0].geocoder.status).toBe("not_read");
  });

  it("BUR next to a place name called Burbank keeps the airport in California and routes to the named place", async () => {
    // The geocoder answers for the named side only: a code never gets its position from a geocoder row, and here there is
    // no row for the code at all, so the table's coordinate stands alone.
    stub((u) => (u.toLowerCase().includes("name=burbank") ? [{ name: "Burbank", latitude: 46.19986, longitude: -119.01278, country: "United States", country_code: "US", admin1: "Washington", feature_code: "PPL", population: 3300 }] : "down"));
    const r: any = await handleRouteEta({ origin: "BUR", destination: "Burbank, Washington" });
    expect(r.origin).toBe(`${BUR.lat},${BUR.lon}`);
    expect(r.endpoint_settlement.origin).toBe("table_code");
    expect(r.endpoint_settlement.destination).toBe("single_name");
    expect(r.verdict).toBe("verified");
  });

  it("a code-shaped token that is not in the table is read as a place name and never verified as a code", async () => {
    // Ulm, Rye, Aix and Pau are real places: a three-letter token missing from the table answers as a name, and the answer
    // says it could be an airport code the table does not cover, so it cannot pass as a settled position.
    const track: string[] = [];
    stub([bursa], { track });
    const r: any = await handleRouteEta({ origin: "QQQ", destination: "LAX" });
    expect(r.measured).not.toBe(false);
    expect(r.endpoint_settlement.origin).toBe("uncovered_code");
    expect(r.endpoint_settlement.verdict).toBe("unverified");
    expect(r.verdict).toBe("unverified");
    expect(track.some((u) => u.includes("QQQ"))).toBe(true);
    const answer = String(r.answer_detail);
    expect(answer).toContain("could be an airport code the table does not cover");
    expect(answer).toContain("not settled");
  });

  it("an uncovered code stays uncovered and unverified even when the dominant rule rewrites how the side settled", async () => {
    // The pair chooser rewrites settledBy to "dominant" for any side with two or more candidates, so uncovered-ness cannot
    // live in settledBy: "Aix to Marseille" came back verified with the fallback note in the same object. Two rows for the
    // token, one unambiguously larger, so the dominant rule fires and the uncovered fact has to survive it.
    stub([
      { name: "Ulm", latitude: 48.39841, longitude: 9.99155, country: "Germany", country_code: "DE", admin1: "Baden-Württemberg", feature_code: "PPL", population: 126329 },
      { name: "Ulm", latitude: 40.0, longitude: -80.0, country: "United States", country_code: "US", admin1: "Pennsylvania", feature_code: "PPL", population: 1200 },
    ]);
    const r: any = await handleRouteEta({ origin: "QQQ", destination: "LAX" });
    expect(r.measured).not.toBe(false);
    expect(r.endpoint_settlement.origin).toBe("uncovered_code");
    expect(r.endpoint_settlement.verdict).toBe("unverified");
    expect(r.verdict).toBe("unverified");
    // The dominant rule did run: the answer says the population settled the side. The verdict still does not follow it.
    expect(String(r.answer_detail)).toContain("unambiguously the largest");
    expect(String(r.answer_detail)).toContain("could be an airport code the table does not cover");
  });
});

describe("a code-shaped miss is never reported as a geocoder failure", () => {
  it("a token missing from the table that cannot be geocoded is a named refusal, not a geocoder error", async () => {
    // The fallback must not make the answer worse: with the geocoder down, a three-letter token that misses the table used
    // to surface GEOCODER_UNAVAILABLE, which reads as our failure. The durable fact is the token.
    stub("down");
    const r: any = await handleRouteEta({ origin: "ZZZ", destination: "LAX" });
    expect(r.measured).toBe(false);
    expect(r.reason_code).toBe("CODE_NOT_IN_TABLE");
    expect(r.verdict).toBe("unverified");
    const answer = String(r.answer_detail ?? r.answer);
    expect(answer).toContain("not in the bundled airport code table");
    expect(answer).toContain("could not be read as a place name either");
  });

  it("an ordinary place name with the geocoder down still reports the geocoder, not a code", async () => {
    stub("down");
    const r: any = await handleRouteEta({ origin: "Somewhereville", destination: "LAX" });
    expect(r.measured).toBe(false);
    expect(r.reason_code).toBe("GEOCODER_UNAVAILABLE");
  });
});

describe("prose endpoints", () => {
  it("reads one span per side out of a sentence and discloses the derivation", async () => {
    stub([{ name: "Burbank", latitude: BUR.lat, longitude: BUR.lon, country: "United States", country_code: "US", admin1: "California", feature_code: "PPL", population: 105000 }]);
    const r: any = await handleRouteEta({ origin: "from Burbank airport to LAX" });
    expect(r.measured).not.toBe(false);
    expect(String(r.answer_detail)).toContain('read the sentence "from Burbank airport to LAX" as two endpoints');
    expect(r.destination).toBe(`${LAX.lat},${LAX.lon}`);
  });

  it("refuses when a sentence is supplied next to a separate destination instead of choosing one", async () => {
    stub([bursa]);
    const r: any = await handleRouteEta({ origin: "from BUR to LAX", destination: "IST" });
    expect(r.reason_code).toBe("PROSE_ENDPOINTS_AMBIGUOUS");
    expect(r.measured).toBe(false);
  });
});

describe("verdict follows the settlement", () => {
  it("an endpoint settled by distance between candidates is never reported verified", async () => {
    // Two rows carrying the name, no population to make either dominant: distance decides, so the answer is a guess.
    stub([
      { name: "Springfield", latitude: 39.79904, longitude: -89.64371, country: "United States", country_code: "US", admin1: "Illinois", feature_code: "PPL" },
      { name: "Springfield", latitude: 37.21533, longitude: -93.29824, country: "United States", country_code: "US", admin1: "Missouri", feature_code: "PPL" },
    ]);
    const r: any = await handleRouteEta({ origin: "Springfield", destination: "LAX" });
    expect(r.endpoint_settlement.origin).toBe("proximity");
    expect(r.endpoint_settlement.destination).toBe("table_code");
    expect(r.verdict).toBe("unverified");
    expect(r.confidence).toBeLessThan(0.7);
    expect(String(r.answer_detail)).toContain("settled by distance between candidates");
  });
});
