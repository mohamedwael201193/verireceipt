// ROUTE_ETA_GENERAL centroid step: the six findings the reviewer raised against the centroid revision, each pinned by a
// test that reds if the fix is reverted.
//
//   (a) routed_as named the city geocoder's own point while the route was measured from the administrative centroid.
//   (b) the basis sentence said "the centroids of the resolved places" when only one side moved, and claimed the
//       alternative pair "was also requested" when no request had been made.
//   (c) the first-row name test was a substring test, so "Kermanshah" passed for "Kerman".
//   (d) a municipality or borough row - a county-sized administrative unit in many countries - was accepted with no
//       region or country agreement check against the place the city geocoder named.
//   (e) the addresstype and name filter had no test of its own; (c) and (d) below are that test.
//   (f) the receipt's own status claims were untested: skipped, refused and resolved now each have to be visible in the
//       stored evidence, and the answer must not claim a basis the receipt does not record.
//
// Offline: the transport is a stub and no live call is made. The three negative rows are real Nominatim captures from
// 2026-12-07, stored unmodified in tests/fixtures/route-geocode (see NOTE.md); what the stubs decide is which real row
// comes back for which query, which is exactly the failure mode each finding describes.
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/route-centroid-filter-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
import { handleRouteEta, resetRouteSourceForTests, resetCentroidLookupForTests, resolveAdminCentroid } from "../src/handlers/routeEta";
import { resetRouteGeocoderForTests } from "../src/handlers/routeGeocoder";
import { getReceiptEvidence } from "../src/core/storage";
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => { resetRouteGeocoderForTests(); resetRouteSourceForTests(); resetCentroidLookupForTests(); });
afterEach(() => vi.unstubAllGlobals());

const fx = (n: string) => readFileSync(join(__dirname, "fixtures/route-geocode", n + ".json"), "utf8");
const OM_KERMAN = fx("open-meteo-kerman"), OM_FRESNO = fx("open-meteo-fresno");
const NOM_KERMAN = fx("nominatim-kerman-california"), NOM_FRESNO = fx("nominatim-fresno-california");
const NOM_KERMANSHAH_CITY = fx("nominatim-kermanshah-city"), NOM_KERMAN_IRAN_CITY = fx("nominatim-kerman-iran-city");
const NOM_BERGEN_MUNICIPALITY = fx("nominatim-bergen-municipality");
const NOM_MUNICH_ENGLISH = fx("nominatim-munich-english"), NOM_OSLO_MUNICIPALITY = fx("nominatim-oslo-municipality");
const OSRM_CITY = fx("osrm-city-point-pair"), OSRM_CENTROID = fx("osrm-centroid-pair");

const PAYLOAD = { origin: "Kerman", destination: "Fresno" };
const KERMAN_CENTROID = "36.7235543,-120.059914";
const FRESNO_CENTROID = "36.7394421,-119.78483";
const KERMAN_CITY_POINT = "36.72356,-120.05988";
const FRESNO_CITY_POINT = "36.74773,-119.77237";
const KERMAN_LABEL = "Kerman, California, United States (" + KERMAN_CITY_POINT + ")";
const FRESNO_LABEL = "Fresno, California, United States (" + FRESNO_CITY_POINT + ")";
/** routed_as prints a point as "lat, lon"; the answer fields print it as "lat,lon". */
const PT = (pair: string) => pair.replace(",", ", ");

/** The pipeline stub: city geocoder and OSRM as in the centroid test, and a Nominatim answer chosen by the caller. */
function stub(nominatim: (q: string) => string) {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (u: unknown) => {
    const url = new URL(String(u));
    urls.push(url.toString());
    if (url.hostname === "geocoding-api.open-meteo.com") {
      const name = url.searchParams.get("name");
      return new Response(name === "Kerman" ? OM_KERMAN : name === "Fresno" ? OM_FRESNO : JSON.stringify({ results: [] }));
    }
    if (url.hostname === "nominatim.openstreetmap.org") return new Response(nominatim(url.searchParams.get("q") ?? ""));
    if (url.hostname === "router.project-osrm.org") return new Response(url.pathname.includes("-119.78483") ? OSRM_CENTROID : OSRM_CITY);
    throw new Error("unexpected fetch " + url.hostname);
  });
  return urls;
}
const realRows = (q: string) => (q.startsWith("Kerman, California") ? NOM_KERMAN : q.startsWith("Fresno") ? NOM_FRESNO : "[]");

it("(a) routed_as names the point the route was measured from, and the ETA sentence names the places", async () => {
  stub(realRows);
  const out: any = await handleRouteEta(PAYLOAD);
  expect(out.reason_code).toBeUndefined();
  // The routed point, twice, each said to be the administrative centroid - and never the city geocoder's own point.
  expect(String(out.routed_as)).toContain(`Kerman, California, United States (${PT(KERMAN_CENTROID)}), the OSM administrative-area centroid of that place`);
  expect(String(out.routed_as)).toContain(`Fresno, California, United States (${PT(FRESNO_CENTROID)}), the OSM administrative-area centroid of that place`);
  expect(String(out.routed_as)).not.toContain(PT(KERMAN_CITY_POINT));
  expect(String(out.routed_as)).not.toContain(PT(FRESNO_CITY_POINT));
  // The sentence a reader sees first names the places, not the point inside them that was not routed.
  expect(String(out.answer_detail)).toContain("over 27.4 km from Kerman, California, United States to Fresno, California, United States.");
  expect(String(out.answer)).toContain("from Kerman, California, United States to Fresno, California, United States.");
  // The receipt still carries both coordinate sets, so the two bases remain re-checkable.
  const parsed = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
  expect(parsed.centroid_resolution.routed_coordinates).toEqual({ origin: KERMAN_CENTROID, destination: FRESNO_CENTROID });
  expect(parsed.centroid_resolution.city_geocoder_coordinates).toEqual({ origin: KERMAN_CITY_POINT, destination: FRESNO_CITY_POINT });
});

it("(b) one side moved: the basis names that side only and never claims a request it did not make", async () => {
  // The destination's administrative area is not in the OSM geocoder's answer, so only the origin moved.
  stub((q) => (q.startsWith("Fresno") ? "[]" : realRows(q)));
  const out: any = await handleRouteEta(PAYLOAD);
  const detail = String(out.answer_detail);
  expect(detail).toContain("The coordinates routed are the OSM administrative-area centroid of the resolved origin, with the other endpoint routed at the city geocoder's own point");
  expect(detail).not.toContain("centroids of the resolved places");
  // The destination really is the city geocoder's own point, in the field and in the sentence.
  expect(out.destination).toBe(FRESNO_CITY_POINT);
  expect(String(out.routed_as)).toContain(PT(FRESNO_CITY_POINT));
  const parsed = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
  expect(parsed.centroid_resolution.origin.status).toBe("resolved");
  expect(parsed.centroid_resolution.destination.status).toBe("refused");
  // The alternative pair was genuinely requested and answered, so that claim is still made and still recorded.
  expect(parsed.centroid_resolution.alternative_route.status).toBe("measured");
  expect(detail).toContain("gives 1505s over 28.3 km");
});

it("(b) no side moved: no centroid basis is claimed, and no alternative read is described", async () => {
  // Both administrative areas come back at exactly the city geocoder's own point, so there is no alternative pair to ask
  // for. This is the branch that used to say a second request "was also requested and did not answer".
  const urls = stub((q) => {
    if (q.startsWith("Kerman")) return JSON.stringify([{ ...JSON.parse(NOM_KERMAN)[0], lat: "36.72356", lon: "-120.05988" }]);
    if (q.startsWith("Fresno")) return JSON.stringify([{ ...JSON.parse(NOM_FRESNO)[0], lat: "36.74773", lon: "-119.77237" }]);
    return "[]";
  });
  const out: any = await handleRouteEta(PAYLOAD);
  const detail = String(out.answer_detail);
  expect(detail).not.toContain("administrative-area centroid");
  expect(detail).not.toContain("was also requested");
  expect(out.origin).toBe(KERMAN_CITY_POINT);
  expect(out.destination).toBe(FRESNO_CITY_POINT);
  // The claim "no alternative read was made" is checked against the requests this run actually issued: one OSRM read,
  // the primary pair. An earlier version of this test asserted the length of a fresh stub's empty log, which proved nothing.
  const osrm = urls.filter((u) => u.includes("router.project-osrm.org"));
  expect(osrm.length).toBe(1);
  // The one read is the city-point pair, in OSRM's lon,lat order: the primary pair, and nothing else.
  expect(osrm[0]).toContain("/driving/-120.05988,36.72356;-119.77237,36.74773?");
  const parsed = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
  expect(parsed.centroid_resolution.alternative_route.status).toBe("not_needed");
});

it("(c) a different city whose name contains the query is refused, not used as the centroid", async () => {
  // Real row: Kermanshah, Iran. Its display name contains "kerman" as a substring, which is all the old test asked for.
  vi.stubGlobal("fetch", async () => new Response(NOM_KERMANSHAH_CITY));
  const lookup = await resolveAdminCentroid(KERMAN_LABEL, Date.now() + 5000);
  expect(lookup.status).toBe("refused");
  expect(lookup.note).toContain('"Kermanshah", which does not match the "Kerman" the city geocoder named');
  expect(lookup.note).not.toContain("different place");
  expect(lookup.lat).toBeUndefined();
});

it("(d) a same-named place outside the label's region is refused", async () => {
  // Real row: Kerman, Iran - same name, city, and the wrong country for a label that says California, United States.
  vi.stubGlobal("fetch", async () => new Response(NOM_KERMAN_IRAN_CITY));
  const lookup = await resolveAdminCentroid(KERMAN_LABEL, Date.now() + 5000);
  expect(lookup.status).toBe("refused");
  expect(lookup.note).toContain("display name does not carry california or united states");
  expect(lookup.note).not.toContain("different place");
});

it("(new) the centroid read asks for English names, so a place named only in its own language still resolves", async () => {
  // The label is English and the row's name is compared against it, so the read has to ask for English. Without the
  // header the OSM geocoder answers "München" for Munich and a correct place fails a comparison it should pass; the
  // reviewer measured exactly that live on 2026-12-07.
  const seen: { url: string; headers: Record<string, string> }[] = [];
  vi.stubGlobal("fetch", async (u: unknown, init?: { headers?: Record<string, string> }) => {
    seen.push({ url: String(u), headers: init?.headers ?? {} });
    return new Response(NOM_MUNICH_ENGLISH);
  });
  const lookup = await resolveAdminCentroid("Munich, Bavaria, Germany (48.13743, 11.57549)", Date.now() + 5000);
  expect(seen.length).toBe(1);
  expect(seen[0].headers["Accept-Language"]).toBe("en");
  expect(seen[0].url).toContain("q=Munich%2C%20Bavaria%2C%20Germany");
  expect(lookup.status).toBe("resolved");
  expect(lookup.name).toBe("Munich");
  expect(lookup.addresstype).toBe("city");
});

it("(new) Oslo is refused on the type, not on the language, once the read asks for English", async () => {
  // Real English row: name "Oslo", display "Oslo, Norway", addresstype municipality. The name and the qualifier both
  // agree, so the only thing refusing it is the settlement-type rule the owner approved - not a "Norge" mismatch.
  vi.stubGlobal("fetch", async () => new Response(NOM_OSLO_MUNICIPALITY));
  const lookup = await resolveAdminCentroid("Oslo, Oslo, Norway (59.91387, 10.75225)", Date.now() + 5000);
  expect(lookup.status).toBe("refused");
  expect(lookup.note).toContain("municipality place rather than a city, town, village or hamlet");
  expect(lookup.note).not.toContain("does not carry");
});

it("(d) a municipality row is refused even when its name and region agree", async () => {
  // Real row: Bergen, Norway, addresstype "municipality" at place_rank 14 - a county-sized unit in many countries, and
  // the same rank the Kerman city row carries, so the type is the only thing that can separate them.
  vi.stubGlobal("fetch", async () => new Response(NOM_BERGEN_MUNICIPALITY));
  const lookup = await resolveAdminCentroid("Bergen, Vestland, Norway (60.39126, 5.32205)", Date.now() + 5000);
  expect(lookup.status).toBe("refused");
  expect(lookup.note).toContain("municipality place rather than a city, town, village or hamlet");
  expect(lookup.note).toContain("not confirmed to be the place the city geocoder named");
});

it("(f) the receipt records skipped and resolved per side, and the answer claims only what it records", async () => {
  const urls = stub(realRows);
  const out: any = await handleRouteEta({ origin: KERMAN_CITY_POINT, destination: "Fresno" });
  expect(out.reason_code).toBeUndefined();
  expect(urls.filter((u) => u.includes("nominatim")).length).toBe(1);
  const parsed = JSON.parse(String((await getReceiptEvidence(out.receipt.receipt_id)).evidence));
  expect(parsed.centroid_resolution.origin.status).toBe("skipped");
  expect(parsed.centroid_resolution.origin.note).toBe("coordinates were given directly, so there is no place name to resolve");
  expect(parsed.centroid_resolution.origin.sha256).toBeNull();
  expect(parsed.centroid_resolution.destination.status).toBe("resolved");
  expect(parsed.centroid_resolution.destination.addresstype).toBe("city");
  expect(typeof parsed.centroid_resolution.destination.sha256).toBe("string");
  expect(parsed.centroid_resolution.routed_coordinates).toEqual({ origin: KERMAN_CITY_POINT, destination: FRESNO_CENTROID });
  // The sentence matches the receipt: one side moved, the given side did not.
  expect(String(out.answer_detail)).toContain("the OSM administrative-area centroid of the resolved destination, with the other endpoint routed at the city geocoder's own point");
  expect(String(out.routed_as)).toContain(`as ${KERMAN_CITY_POINT}`); // a given point is printed as given
  expect(String(out.routed_as)).toContain(`Fresno, California, United States (${PT(FRESNO_CENTROID)}), the OSM administrative-area centroid of that place`);
});
