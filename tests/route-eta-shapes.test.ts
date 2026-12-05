import { beforeEach, afterAll, afterEach, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/route-eta-shapes-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { resetRouteGeocoderForTests } from "../src/handlers/routeGeocoder";
import { handleRouteEta, coordsInLabel, resetRouteSourceForTests } from "../src/handlers/routeEta";
beforeEach(() => { resetRouteGeocoderForTests(); resetRouteSourceForTests(); });
const corpus = readFileSync(join(__dirname, "fixtures/route-eta/osrm-corpus-to-calallen.json"), "utf8");
const Q = { origin: "27.345,-97.225", destination: "27.8006,-97.3961" };
const stub = (body: string | "ERR", status = 200) => vi.stubGlobal("fetch", async () => { if (body === "ERR") throw new Error("down"); return new Response(body, { status }); });
const EMPTY = ["duration", "duration_seconds", "duration_minutes", "distance_km", "distance_m", "origin", "destination"];
async function unmeasured(q: Record<string, string | undefined>, code: string, sentence: string) {
  const out: any = await handleRouteEta(q);
  expect(out.reason_code).toBe(code);
  expect(out.measured).toBe(false);
  expect(out.verdict).toBe("unverified");
  expect(out.confidence).toBe(0);
  for (const f of EMPTY) expect(out[f]).toBeNull();
  expect(out.answer).toBe(sentence);
  return out;
}
const S = (r: string) => `No value was measured: ${r}. No result is claimed, and no receipt was written for this answer.`;
it("missing origin", () => unmeasured({ destination: "x" }, "MISSING_PLACE", S("the origin was not supplied, so no route was measured; send a place name or lat,lon for both")));
it("missing destination", () => unmeasured({ origin: "x" }, "MISSING_PLACE", S("the destination was not supplied, so no route was measured; send a place name or lat,lon for both")));
it("unreachable routing source", async () => { stub("ERR"); await unmeasured(Q, "OSRM_UNREACHABLE", S("the routing source could not be reached, so no duration was measured")); });
it("no route", async () => { stub(JSON.stringify({ code: "NoRoute", message: "x" })); await unmeasured(Q, "NO_ROUTE", S("the routing source found no driving route between the two places, so no duration was measured")); });
it("unusable route body", async () => { stub(JSON.stringify({ code: "Ok", routes: [{ distance: 5 }], waypoints: [] })); await unmeasured(Q, "NO_USABLE_ROUTE", S("the routing source answered without a usable duration or waypoint, so no duration was measured")); });
it("whitespace separated coordinates are accepted and the served sentence names input and resolved place", async () => {
  stub(corpus);
  const out: any = await handleRouteEta({ origin: "27.345 -97.225", destination: "27.8006 -97.3961" });
  expect(out.reason_code).toBeUndefined();
  expect(out.duration).toBe(5282);
  expect(out.answer).toBe("Driving ETA 88 min (5282s) over 64.7 km from 27.345,-97.225 to 27.8006,-97.3961.");
  expect(out.routed_as).toBe("Routed origin \"27.345 -97.225\" as 27.345,-97.225 and destination \"27.8006 -97.3961\" as 27.8006,-97.3961.");
});

it("a named place is served with the input, the resolved name and its coordinates", async () => {
  vi.stubGlobal("fetch", async (u: unknown) => {
    const url = String(u);
    if (url.startsWith("https://geocoding-api.open-meteo.com/")) return new Response(JSON.stringify({ results: [{ name: "Calallen", latitude: 27.8006, longitude: -97.3961, country: "United States", admin1: "Texas", country_code: "US", feature_code: "PPL" }] }));
    return new Response(corpus);
  });
  const out: any = await handleRouteEta({ origin: "27.345,-97.225", destination: "Calallen" });
  expect(out.answer_detail).toContain('Routed origin "27.345,-97.225" as 27.345,-97.225 and destination "Calallen" as Calallen, Texas, United States (27.8006, -97.3961).');
});
it("an unknown place is unmeasured and names the destination side", async () => {
  vi.stubGlobal("fetch", async (u: unknown) => new Response(String(u).includes("open-meteo") ? '{"results":[]}' : '{"features":[]}'));
  await unmeasured({ origin: "27.345,-97.225", destination: "Zzqx Nowhere" }, "PLACE_NOT_FOUND", S("neither geocoder returned a location for the destination, so no route was measured; a place name with its city, or lat,lon, may resolve"));
});

it("coordinates already in a label are found as whole tokens, never as a digit run inside a name", () => {
  expect(coordsInLabel("Calallen, Texas, United States (27.8006, -97.3961)", 27.8006, -97.3961)).toBe(true);
  expect(coordsInLabel("27.345,-97.225", 27.345, -97.225)).toBe(true);
  expect(coordsInLabel("Suite 30 Cafe, Springfield", 30, -97)).toBe(false);
  expect(coordsInLabel("Route 27.3456, Somewhere -97.2251", 27.345, -97.225)).toBe(false);
  expect(coordsInLabel("Unit 127.345, -97.225 Main St", 27.345, -97.225)).toBe(false);
});
it("a non-API fault answers unmeasured, with a closed log line and no input", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const out: any = await handleRouteEta({ origin: { secret: "x" } as any, destination: "27.8006,-97.3961" });
  expect(out.measured).toBe(false);
  expect(out.answer).toContain("No value was measured");
  const lines = warn.mock.calls.map((c) => String(c[0]));
  expect(lines.map((l) => JSON.parse(l))).toContainEqual({ event: "route_eta_internal_fault", code: "unexpected" });
  expect(lines.join("")).not.toContain("secret");
  warn.mockRestore();
});
