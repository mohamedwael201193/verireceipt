// Logging-only label for a failed Open-Meteo geocoder step. Bodies are the real Open-Meteo geocoder bodies captured
// 2026-11-26 (tests/fixtures/weather-archive/unbound); where a body is derived (sliced results, edited populations) the
// test says so. Failing fetches (429, timeout, transport) are INJECTED fetch behaviours, labelled synthetic.
import { readFileSync } from "node:fs";
import { it, expect, vi, afterEach, beforeEach, describe } from "vitest";
import { resolveArchiveLocation, geocodeFailureOutcome, pickGeocode } from "../src/handlers/openMeteoArchive";
import { createWiredWeatherHandlers } from "../src/handlers/weatherWired";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
const fx = (n: string) => readFileSync(`tests/fixtures/weather-archive/unbound/${n}.json`, "utf8");
const signal = new AbortController().signal;
const q = (location: string) => ({ location, date: "2026-11-15" }) as any;
const respond = (body: string, status = 200) => vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
const lines = (): Array<Record<string, unknown>> => vi.mocked(console.warn).mock.calls
  .map((c) => { try { return JSON.parse(String(c[0])); } catch { return undefined; } })
  .filter((l): l is Record<string, unknown> => l?.event === "weather_geocode_failed");
beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const sliced = (slug: string, n: number) => { const d = JSON.parse(fx(`${slug}-geocode`)); d.results = d.results.slice(0, n); return JSON.stringify(d); };

describe("weather_geocode_failed", () => {
  it("no results at all (real empty body): no_exact_place, results bucket 0", async () => {
    respond(fx("none-geocode"));
    await expect(resolveArchiveLocation(q("Nowhereville"), signal)).rejects.toThrow("no exact");
    expect(lines()).toEqual([{ event: "weather_geocode_failed", geocode_outcome: "no_exact_place", results_count_bucket: "0", word_count_bucket: "1", has_qualifier: false }]);
  });
  it("results that are not populated places: no_exact_place with the result count", async () => {
    respond(fx("tokyo-geocode").replace(/"feature_code":"PPL[A-Z0-9]*"/g, '"feature_code":"MT"')); // derived: feature codes edited
    await expect(resolveArchiveLocation(q("Tokyo"), signal)).rejects.toThrow("no exact");
    expect(lines()[0]).toMatchObject({ geocode_outcome: "no_exact_place", results_count_bucket: "4_plus" });
  });
  it("a real ambiguous body resolves to the most populous exact match and logs nothing", async () => {
    respond(fx("springfield-geocode"));
    const out = await resolveArchiveLocation(q("Springfield"), signal);
    expect(out.name).toBe("Springfield, US");
    expect(String(out.geo?.ambiguity)).toContain("the name matched 10 places; read Springfield, Missouri, US as the most populous exact match; also matched Springfield, Massachusetts, US; Springfield, Illinois, US; Springfield, Oregon, US; Springfield, Ohio, US; Springfield, Virginia, US and 4 more");
    expect(lines()).toHaveLength(0);
  });
  it("two equal-population same-name hits (derived from the Springfield body): ambiguous, bucket 2_3", async () => {
    const d = JSON.parse(fx("springfield-geocode"));
    const hits = d.results.filter((r: any) => r.name === "Springfield" && /^PPL/.test(r.feature_code)).slice(0, 2).map((r: any) => ({ ...r, population: 1000 }));
    expect(hits).toHaveLength(2);
    respond(JSON.stringify({ results: hits }));
    await expect(resolveArchiveLocation(q("Springfield"), signal)).rejects.toThrow("ambiguous");
    expect(lines()[0]).toMatchObject({ geocode_outcome: "ambiguous", results_count_bucket: "2_3" });
  });
  it("bucket edges on derived Tokyo bodies (feature codes edited so none qualifies): [] is 0, 3 is 2_3, 4 is 4_plus", async () => {
    const edit = (n: number) => JSON.stringify({ results: JSON.parse(fx("tokyo-geocode")).results.slice(0, n).map((r: any) => ({ ...r, feature_code: "MT" })) });
    const got: unknown[] = [];
    for (const n of [0, 3, 4]) {
      vi.mocked(console.warn).mockClear();
      respond(edit(n));
      await expect(resolveArchiveLocation(q("Tokyo"), signal)).rejects.toThrow("no exact");
      got.push(lines()[0]?.results_count_bucket);
    }
    expect(got).toEqual(["0", "2_3", "4_plus"]);
  });
  it("wrong qualifier on a real body: qualifier_no_match with has_qualifier true", async () => {
    respond(fx("paris-geocode"));
    await expect(resolveArchiveLocation(q("Paris, Narnia"), signal)).rejects.toThrow("qualifier matched no place");
    expect(lines()).toEqual([{ event: "weather_geocode_failed", geocode_outcome: "qualifier_no_match", results_count_bucket: "4_plus", word_count_bucket: "1", has_qualifier: true }]);
  });
  it("one result and a multi-word city: bucket 1 and word bucket 2, 3, 4_plus", async () => {
    respond(sliced("tokyo", 1)); // derived: one result
    await expect(resolveArchiveLocation(q("Nothing Here"), signal)).rejects.toThrow("no exact");
    expect(lines()[0]).toMatchObject({ results_count_bucket: "1", word_count_bucket: "2" });
    await expect(resolveArchiveLocation(q("A Big City"), signal)).rejects.toThrow();
    await expect(resolveArchiveLocation(q("Very Long Name Of City"), signal)).rejects.toThrow();
    expect(lines().map((l) => l.word_count_bucket)).toEqual(["2", "3", "4_plus"]);
  });
  it("the city part counts words, and a qualifier is not part of it", async () => {
    respond(fx("none-geocode"));
    await expect(resolveArchiveLocation(q("Salt Lake City, Utah"), signal)).rejects.toThrow();
    expect(lines()[0]).toMatchObject({ word_count_bucket: "3", has_qualifier: true });
  });
  it("invalid JSON from the geocoder: parse_error, bucket n/a", async () => {
    respond("<html>not json</html>");
    await expect(resolveArchiveLocation(q("Tokyo"), signal)).rejects.toThrow();
    expect(lines()[0]).toMatchObject({ geocode_outcome: "parse_error", results_count_bucket: "n/a" });
  });
  it.each([[429, "http_429"], [403, "http_403"], [500, "http_5xx"], [503, "http_5xx"], [404, "http_other"]] as const)("HTTP %s: %s, no body so bucket n/a", async (status, outcome) => {
    respond("", status);
    await expect(resolveArchiveLocation(q("Tokyo"), signal)).rejects.toThrow(`weather source HTTP ${status}`);
    expect(lines()[0]).toMatchObject({ geocode_outcome: outcome, results_count_bucket: "n/a" });
  });
  it("injected timeout and transport failures keep the same error object", async () => {
    const abort = new DOMException("The operation was aborted", "AbortError");
    vi.stubGlobal("fetch", vi.fn(async () => { throw abort; }));
    await expect(resolveArchiveLocation(q("Tokyo"), signal)).rejects.toBe(abort);
    const net = new TypeError("fetch failed");
    vi.stubGlobal("fetch", vi.fn(async () => { throw net; }));
    await expect(resolveArchiveLocation(q("Tokyo"), signal)).rejects.toBe(net);
    const odd = new Error("something else");
    vi.stubGlobal("fetch", vi.fn(async () => { throw odd; }));
    await expect(resolveArchiveLocation(q("Tokyo"), signal)).rejects.toBe(odd);
    expect(lines().map((l) => l.geocode_outcome)).toEqual(["timeout", "transport", "other"]);
  });
  it("strict picking still refuses an ambiguous name with the same error object and message", () => {
    const e = (() => { try { pickGeocode("Springfield", fx("springfield-geocode")); } catch (x) { return x; } })();
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toBe("geocoder match is ambiguous");
  });
  it("a reviewed binding logs nothing and never calls the geocoder", async () => {
    const f = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", f);
    const out = await resolveArchiveLocation(q("London"), signal);
    expect(out.geo).toBeUndefined();
    expect(f).not.toHaveBeenCalled();
    expect(lines()).toHaveLength(0);
  });
  it("a successful unbound resolve logs nothing", async () => {
    respond(fx("tokyo-geocode"));
    const out = await resolveArchiveLocation(q("Tokyo"), signal);
    expect(out.name).toBe("Tokyo, JP");
    expect(lines()).toHaveLength(0);
  });
  it("the line holds only closed fields: no location, country, coordinates, URL or text", async () => {
    respond(fx("paris-geocode"));
    await resolveArchiveLocation(q("Paris, Narnia"), signal).catch(() => {});
    expect(Object.keys(lines()[0]).sort()).toEqual(["event", "geocode_outcome", "has_qualifier", "results_count_bucket", "word_count_bucket"]);
    expect(JSON.stringify(lines())).not.toMatch(/paris|narnia|france|open-meteo|http|48\.8|geocoder found|population/i);
  });
  it("a throwing logger cannot change the thrown error", async () => {
    vi.mocked(console.warn).mockImplementation(() => { throw new Error("sink down"); });
    respond(fx("none-geocode"));
    await expect(resolveArchiveLocation(q("Nowhereville"), signal)).rejects.toThrow("no exact");
  });
  it("end to end through the weather handler: the value is served with the place named", async () => {
    vi.stubGlobal("fetch", vi.fn(async (u: unknown) => {
      const url = new URL(String(u));
      if (url.hostname.startsWith("geocoding-api")) return new Response(fx("springfield-geocode"));
      const d = JSON.parse(fx("tokyo-archive-2026-11-15")); d.latitude = 37.215; d.longitude = -93.298;
      return new Response(JSON.stringify(d));
    }));
    const out: any = await createWiredWeatherHandlers().past({ location: "Springfield", date: "2026-11-15" });
    expect(out.verdict).toBe("verified");
    expect(typeof out.temp_max_c).toBe("number");
    expect(String(out.answer)).toContain("Location note: the name matched 10 places; read Springfield, Missouri, US as the most populous exact match; also matched Springfield, Massachusetts, US; Springfield, Illinois, US; Springfield, Oregon, US; Springfield, Ohio, US; Springfield, Virginia, US and 4 more");
    expect(out.place_ambiguity).toContain("read Springfield, Missouri, US");
    expect(lines()).toHaveLength(0);
  });
  it("classifier edges (injected error objects, labelled)", () => {
    expect(geocodeFailureOutcome(new Error("weather source HTTP 429"), false)).toBe("http_429");
    expect(geocodeFailureOutcome(new Error("weather source HTTP 599"), false)).toBe("http_5xx");
    expect(geocodeFailureOutcome(new Error("weather source HTTP 499"), false)).toBe("http_other");
    expect(geocodeFailureOutcome(new Error("weather source HTTP 500"), false)).toBe("http_5xx");
    expect(geocodeFailureOutcome(new Error("geocoder match is ambiguous"), false)).toBe("other");
    expect(geocodeFailureOutcome(new Error("weather source HTTP 429"), true)).toBe("other");
    expect(geocodeFailureOutcome(new Error("deadline exceeded"), false)).toBe("timeout");
    expect(geocodeFailureOutcome("nope", false)).toBe("other");
  });
});
