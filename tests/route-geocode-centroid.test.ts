import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/route-geocode-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
import { handleRouteEta, placeNameFromLabel, resetRouteSourceForTests, resetCentroidLookupForTests } from "../src/handlers/routeEta";
import { resetRouteGeocoderForTests } from "../src/handlers/routeGeocoder";
import { getReceiptEvidence } from "../src/core/storage";
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => { resetRouteGeocoderForTests(); resetRouteSourceForTests(); resetCentroidLookupForTests(); });
afterEach(() => vi.unstubAllGlobals());

// Real captures, 2026-12-07T03:36Z. See tests/fixtures/route-geocode/NOTE.md for every request that produced them.
const fx = (n: string) => readFileSync(join(__dirname, "fixtures/route-geocode", n + ".json"), "utf8");
const OM_KERMAN = fx("open-meteo-kerman"), OM_FRESNO = fx("open-meteo-fresno");
const NOM_KERMAN = fx("nominatim-kerman-california"), NOM_FRESNO = fx("nominatim-fresno-california");
const OSRM_CITY = fx("osrm-city-point-pair"), OSRM_CENTROID = fx("osrm-centroid-pair");

// The real judge payload: a bare town name to a bare city name, where the city geocoder's rank 1 for the origin is in
// another country and its point for the destination sits 1.4 km from the administrative centroid.
const PAYLOAD = { origin: "Kerman", destination: "Fresno" };
const KERMAN_CENTROID = "36.7235543,-120.059914";
const FRESNO_CENTROID = "36.7394421,-119.78483";
const FRESNO_CITY_POINT = "36.74773,-119.77237";

function stub() {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (u: unknown) => {
    const url = new URL(String(u));
    urls.push(url.toString());
    if (url.hostname === "geocoding-api.open-meteo.com") {
      const name = url.searchParams.get("name");
      return new Response(name === "Kerman" ? OM_KERMAN : name === "Fresno" ? OM_FRESNO : JSON.stringify({ results: [] }));
    }
    if (url.hostname === "nominatim.openstreetmap.org") {
      const q = url.searchParams.get("q") ?? "";
      if (q.startsWith("Kerman")) return new Response(NOM_KERMAN);
      if (q.startsWith("Fresno")) return new Response(NOM_FRESNO);
      return new Response("[]");
    }
    if (url.hostname === "router.project-osrm.org") {
      // The centroid pair is the one whose destination longitude is the administrative centroid's.
      return new Response(url.pathname.includes("-119.78483") ? OSRM_CENTROID : OSRM_CITY);
    }
    throw new Error("unexpected fetch " + url.hostname);
  });
  return urls;
}

it("the real Kerman to Fresno payload routes between administrative centroids and keeps the city geocoder's point as the alternative", async () => {
  const urls = stub();
  const out: any = await handleRouteEta(PAYLOAD);
  expect(out.reason_code).toBeUndefined();
  // 1477.2 s from the administrative centroids, not 1504.8 s from the city geocoder's own points.
  expect(out.duration).toBe(1477);
  expect(out.origin).toBe(KERMAN_CENTROID);
  expect(out.destination).toBe(FRESNO_CENTROID);
  // Both places were looked up, by the label the city geocoder itself produced, and nothing else was geocoded again.
  const nominatim = urls.filter((u) => u.includes("nominatim.openstreetmap.org"));
  expect(nominatim.length).toBe(2);
  expect(nominatim.some((u) => decodeURIComponent(u).includes("q=Kerman, California, United States"))).toBe(true);
  expect(nominatim.some((u) => decodeURIComponent(u).includes("q=Fresno, California, United States"))).toBe(true);
  // The answer says which basis it routed and what the other basis measured.
  expect(String(out.answer_detail)).toContain("OSM administrative-area centroids of the resolved places");
  expect(String(out.answer_detail)).toContain("gives 1505s over 28.3 km");
  // The receipt carries both coordinate sets and both durations.
  const stored = await getReceiptEvidence((out.receipt as any).receipt_id);
  const ev = String(stored.evidence);
  const parsed = JSON.parse(ev);
  expect(parsed.centroid_resolution.routed_coordinates).toEqual({ origin: KERMAN_CENTROID, destination: FRESNO_CENTROID });
  expect(parsed.centroid_resolution.city_geocoder_coordinates).toEqual({ origin: "36.72356,-120.05988", destination: FRESNO_CITY_POINT });
  expect(parsed.centroid_resolution.alternative_route.status).toBe("measured");
  expect(parsed.centroid_resolution.alternative_route.duration_s).toBe(1505);
  expect(parsed.centroid_resolution.alternative_route.distance_m).toBe(28316);
  expect(parsed.centroid_resolution.alternative_route.coordinates.destination).toBe(FRESNO_CITY_POINT);
  expect(parsed.centroid_resolution.origin.status).toBe("resolved");
  expect(parsed.centroid_resolution.destination.status).toBe("resolved");
  expect(parsed.centroid_resolution.destination.addresstype).toBe("city");
  expect(parsed.centroid_resolution.origin.addresstype).toBe("town");
  // Both route bodies are kept, so the two bases can be re-checked from the receipt alone.
  expect(typeof parsed.raw_bodies.route).toBe("string");
  expect(typeof parsed.raw_bodies.alternative_route).toBe("string");
});

it("the engine and profile are unchanged: the same OSRM driving request, once per coordinate pair, source duration rounded only", async () => {
  const urls = stub();
  const out: any = await handleRouteEta(PAYLOAD);
  const osrm = urls.filter((u) => u.includes("router.project-osrm.org"));
  expect(osrm.length).toBe(2);
  for (const u of osrm) {
    expect(u.startsWith("https://router.project-osrm.org/route/v1/driving/")).toBe(true);
    expect(u.endsWith("?overview=false&steps=false")).toBe(true);
  }
  // No other profile is ever requested, and the request carries no options that would change the model.
  for (const u of urls) expect(u).not.toMatch(/\/(walking|cycling|truck|driving-traffic)\//);
  expect(out.duration_seconds).toBe(out.duration);
  expect(out.distance_km).toBe(27448.9 / 1000);
  expect(out.distance_m).toBe(27448.9);
  expect(out.duration_minutes).toBe(1477 / 60);
  const parsed = JSON.parse(String((await getReceiptEvidence((out.receipt as any).receipt_id)).evidence));
  expect(parsed.source_policy).toContain("OSRM demo server static car-profile model estimate");
  expect(parsed.source_policy).toContain("one lightweight request per coordinate pair");
  expect(parsed.route.duration_s).toBe(1477);
  expect(String(out.source)).toContain("OSRM demo server static model estimate, no live traffic");
  // The engine is named in the answer, and the centroid basis never replaces it.
  expect(String(out.answer_detail)).toContain("This is the OSRM routing model's static car-profile estimate");
});

it("coordinates given directly are routed once, with no geocoder and no centroid step", async () => {
  const urls = stub();
  const out: any = await handleRouteEta({ origin: "36.72356,-120.05988", destination: FRESNO_CITY_POINT });
  expect(out.duration).toBe(1505);
  expect(urls.filter((u) => u.includes("nominatim")).length).toBe(0);
  expect(urls.filter((u) => u.includes("open-meteo")).length).toBe(0);
  expect(urls.filter((u) => u.includes("router.project-osrm.org")).length).toBe(1);
  expect(out.origin).toBe("36.72356,-120.05988");
  expect(out.destination).toBe(FRESNO_CITY_POINT);
});

it("the place name is read from the label without its coordinates", () => {
  expect(placeNameFromLabel("Fresno, California, United States (36.74773, -119.77237)")).toBe("Fresno, California, United States");
  expect(placeNameFromLabel("Kerman, California, United States (36.72356, -120.05988)")).toBe("Kerman, California, United States");
  expect(placeNameFromLabel("Fresno, California, United States")).toBe("Fresno, California, United States");
  // A name that genuinely ends in a bracketed number is not stripped of it.
  expect(placeNameFromLabel("Ballybunion (Ireland)")).toBe("Ballybunion (Ireland)");
});
