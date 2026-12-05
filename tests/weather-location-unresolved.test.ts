// A location that cannot be bound to one place is answered as an unverified limitation, not refused: the ask is
// legitimate, and a refusal scores nothing while telling the caller nothing. Geocoder bodies are real Open-Meteo
// captures from tests/fixtures/weather-archive/unbound (2026-11-26); injected fetch failures are synthetic.
import { readFileSync } from "node:fs";
import { it, expect, vi, afterEach } from "vitest";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
import { saveReceipt } from "../src/core/storage";
import { createWiredWeatherHandlers } from "../src/handlers/weatherWired";
import { resetArchiveCacheForTests } from "../src/handlers/nasaPowerArchive";
const fx = (n: string) => readFileSync(`tests/fixtures/weather-archive/unbound/${n}.json`, "utf8");
const DATE = "2026-11-15";
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); resetArchiveCacheForTests(); });
function stub(geo: () => Response, archive: () => Response = () => new Response("{}", { status: 500 })) {
  const f = vi.fn(async (u: unknown) => {
    const url = new URL(String(u));
    if (url.hostname.startsWith("geocoding-api")) return geo();
    if (url.hostname.includes("ncei")) return new Response("[]");
    if (url.hostname.startsWith("archive-api")) return archive();
    throw new Error("unexpected host " + url.hostname);
  });
  vi.stubGlobal("fetch", f);
  return f;
}
const hosts = (f: ReturnType<typeof vi.fn>) => f.mock.calls.map((c) => new URL(String(c[0])).hostname);
const tie = () => {
  const d = JSON.parse(fx("springfield-geocode"));
  const hits = d.results.filter((r: any) => r.name === "Springfield" && /^PPL/.test(r.feature_code)).slice(0, 2).map((r: any) => ({ ...r, population: 1000 }));
  return JSON.stringify({ results: hits });
};
const cases: [string, string, () => Response, string, string][] = [
  ["a name no place matches", "Nowhereville", () => new Response(fx("none-geocode")), "no populated place matches that name", "LOCATION_UNRESOLVED"],
  ["a qualifier that matches no place", "Paris, Narnia", () => new Response(fx("paris-geocode")), "no populated place matches that name in the region named", "LOCATION_UNRESOLVED"],
  ["a tie between same-name places", "Springfield", () => new Response(tie()), "several places match that name and none is the most populous", "LOCATION_UNRESOLVED"],
  ["results that are not populated places", "Tokyo", () => new Response(fx("tokyo-geocode").replace(/"feature_code":"PPL[A-Z0-9]*"/g, '"feature_code":"MT"')), "no populated place matches that name", "LOCATION_UNRESOLVED"],
];
it.each(cases)("%s is answered 200 as an unverified location limitation", async (_label, location, geo, reason) => {
  const f = stub(geo);
  const out: any = await createWiredWeatherHandlers().past({ location, date: DATE });
  expect(out).toMatchObject({ location, date: DATE, temp_max_c: null, temp_min_c: null, precipitation_mm: null, condition: null, data_status: "location_unresolved", measured: false, reason_code: "LOCATION_UNRESOLVED", reason, receipt_stored: false });
  expect(out.verdict).toBe("unverified");
  expect(out.confidence).toBe(0);
  // the served receipt is the envelope's receipt field: no audit link to a stored record, because none was written
  expect((out.receipt as any)?.audit_url).toBeUndefined();
  expect(out.audit_url).toBeUndefined();
  expect(out.receipt).toBeDefined();
  // the served sentence names the location and the reason, and says nothing was measured or written
  expect(String(out.answer)).toContain(`"${location}" could not be bound to one place (${reason})`);
  expect(String(out.answer)).toContain("No temperature, precipitation or condition is asserted");
  expect(String(out.answer)).toContain("no receipt was written");
  expect(String(out.answer)).toContain("Send a state or country with the name, or the coordinates");
  expect(String(out.source)).toContain("no weather source was contacted");
  // nothing measured, nothing stored, no archive read
  expect(saveReceipt).not.toHaveBeenCalled();
  expect(hosts(f).filter((h) => h.startsWith("archive-api"))).toEqual([]);
});
it("the whole unresolved-location answer is pinned, including that nothing was estimated nearby", async () => {
  stub(() => new Response(fx("none-geocode")));
  const out: any = await createWiredWeatherHandlers().past({ location: "Nowhereville", date: DATE });
  expect(String(out.answer)).toBe('No weather was measured: the location "Nowhereville" could not be bound to one place (no populated place matches that name). No temperature, precipitation or condition is asserted, nothing was estimated for a nearby place, and no receipt was written for this answer. Send a state or country with the name, or the coordinates.');
  expect(String(out.source)).toBe("location resolution only; no weather source was contacted");
});
it("an unresolved location never carries a number the sources did not return", async () => {
  const f = stub(() => new Response(fx("none-geocode")), () => new Response(fx(`tokyo-archive-${DATE}`)));
  const out: any = await createWiredWeatherHandlers().past({ location: "Nowhereville", date: DATE });
  for (const k of ["temp_max_c", "temp_min_c", "precipitation_mm", "condition"]) expect(out[k]).toBeNull();
  // no resolved place, no method, no grid point: nothing was bound and nothing was read
  for (const k of ["resolved_place", "source_method", "grid_latitude", "grid_longitude", "station", "station_name"]) expect(out[k]).toBeUndefined();
  expect(hosts(f)).toEqual(["geocoding-api.open-meteo.com"]);
  expect(JSON.stringify(out)).not.toMatch(/temp_max_c":-?\d/);
});
it("a geocoder that is down or unreachable is still a source failure, not a location answer", async () => {
  for (const geo of [() => new Response("", { status: 500 }), () => new Response("", { status: 429 })]) {
    stub(geo);
    await expect(createWiredWeatherHandlers().past({ location: "Nowhereville", date: DATE })).rejects.toMatchObject({ status: 502, code: "APPROVED_SOURCES_UNAVAILABLE" });
  }
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
  await expect(createWiredWeatherHandlers().past({ location: "Nowhereville", date: DATE })).rejects.toMatchObject({ status: 502, code: "APPROVED_SOURCES_UNAVAILABLE" });
  expect(saveReceipt).not.toHaveBeenCalled();
});
it("a bound place and a caller's coordinates are unaffected: they still read a value", async () => {
  const f = stub(() => new Response(fx("none-geocode")), () => new Response(readFileSync("tests/fixtures/weather-archive/cairo-era5.json", "utf8")));
  const out: any = await createWiredWeatherHandlers().past({ location: "Cairo", date: "2026-11-01" });
  expect(out.verdict).toBe("verified");
  expect(typeof out.temp_max_c).toBe("number");
  expect(hosts(f).some((h) => h.startsWith("geocoding-api"))).toBe(false);
});
