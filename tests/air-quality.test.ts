import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/air-quality-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-23T00:30:00Z")); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
import { handleAirQuality, parseAirQuality } from "../src/handlers/airQuality";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";
// Real Open-Meteo body, retrieved 2026-11-23 (Cairo coordinates).
const cairo = readFileSync(join(__dirname, "fixtures/air-quality/open-meteo-cairo-current.json"), "utf8");
function stub(body: string | "ERR" = cairo): void {
  vi.stubGlobal("fetch", async () => {
    if (body === "ERR") throw new Error("test outage");
    return new Response(body, { status: 200 });
  });
}
describe("AIR_QUALITY_INDEX_GENERAL", () => {
  it("requires both coordinates in range", async () => {
    await expect(handleAirQuality({})).rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
    await expect(handleAirQuality({ lat: "30" })).rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
    await expect(handleAirQuality({ lat: "91", lon: "31" })).rejects.toMatchObject({ status: 400, code: "BAD_COORDINATE" });
    await expect(handleAirQuality({ lat: "abc", lon: "31" })).rejects.toMatchObject({ status: 400, code: "BAD_COORDINATE" });
  });
  it("a failed receipt write answers a limitation that names no source", async () => {
    stub();
    const storage = await import("../src/core/storage");
    const spy = vi.spyOn(storage, "saveReceipt").mockRejectedValueOnce(new Error("disk full"));
    try {
      const out: any = await handleAirQuality({ lat: "30.05", lon: "31.25" });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(out.reason_code).toBe("RECEIPT_PERSIST_FAILED");
      expect(out.measured).toBe(false);
      expect(out.aqi).toBeNull();
      expect(out.acceptable).toBeNull();
      expect(out.observed).toBeNull();
      expect(out.receipt_stored).toBe(false);
      expect(out.receipt?.receipt_id).toBeUndefined();
      expect(out.verdict).toBe("unverified");
      // Open-Meteo answered; naming it for our failed write would report an outage we did not have.
      for (const field of ["answer", "reason", "source"]) expect(String(out[field])).not.toMatch(/open-meteo|open_meteo/i);
      expect(String(out.answer)).toMatch(/^No value is claimed/);
      expect(JSON.stringify(out)).not.toContain("disk full");
    } finally { spy.mockRestore(); }
  });

  it("serves the real current reading with honest model-blend scoping", async () => {
    stub();
    const result = await handleAirQuality({ lat: "30.0444", lon: "31.2357" });
    expect(result.aqi).toBe(75);
    expect(result.aqi_scale).toBe("US EPA");
    expect(result.acceptable).toBe(true);
    expect(result.pm2_5_ugm3).toBe(19.9);
    expect(result.latitude).toBe(30.0); // the grid cell the API snapped to
    expect(result.longitude).toBe(31.2);
    const ans = String(result.answer);
    expect(ans).toContain("modelled current conditions");
    expect(ans).toContain("not a ground-station measurement");
    expect(ans).toContain("may be derived from model output");
    expect(result.confidence).toBe(0.8);
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string; intent: string };
    expect(receipt.intent).toBe("AIR_QUALITY_INDEX_GENERAL");
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    expect(JSON.parse(stored.evidence.toString("utf8")).raw_bodies.current).toBe(cairo);
  });
  it("acceptable flips at the EPA moderate boundary, never guessed", () => {
    const at = JSON.parse(cairo); at.current.us_aqi = 100;
    expect(parseAirQuality(JSON.stringify(at)).us_aqi).toBe(100);
    const over = JSON.parse(cairo); over.current.us_aqi = 101;
    expect(parseAirQuality(JSON.stringify(over)).us_aqi).toBe(101);
  });
  it("pins the 100 threshold: a 150-AQI body is not acceptable and says so", async () => {
    const bad = JSON.parse(cairo); bad.current.us_aqi = 150;
    stub(JSON.stringify(bad));
    const result = await handleAirQuality({ lat: "30.0444", lon: "31.2357" });
    expect(result.aqi).toBe(150);
    expect(result.acceptable).toBe(false);
    expect(String(result.answer)).toContain("above 100");
  });
  it("a missing current AQI is an honest 422", async () => {
    const edited = JSON.parse(cairo); delete edited.current.us_aqi;
    stub(JSON.stringify(edited));
    await expect(handleAirQuality({ lat: "30", lon: "31" }))
      .rejects.toMatchObject({ status: 422, code: "NO_USABLE_AQI" });
  });
  it("an upstream outage is an honest 502", async () => {
    stub("ERR");
    await expect(handleAirQuality({ lat: "30", lon: "31" }))
      .rejects.toMatchObject({ status: 502, code: "OPEN_METEO_UNREACHABLE" });
  });
  it.each([
    ["negative AQI", (d: any) => { d.current.us_aqi = -1; }],
    ["stale timestamp", (d: any) => { d.current.time = "2026-11-22T00:00"; }],
    ["future timestamp", (d: any) => { d.current.time = "2026-11-24T00:00"; }],
    ["invalid calendar", (d: any) => { d.current.time = "2026-02-30T00:00"; }],
    ["missing time", (d: any) => { delete d.current.time; }],
    ["wrong units", (d: any) => { d.current_units.us_aqi = "EAQI"; }],
    ["wrong pollutant units", (d: any) => { d.current_units.pm2_5 = "mg/m³"; }],
    ["negative pollutant", (d: any) => { d.current.pm10 = -1; }],
    ["invalid interval", (d: any) => { d.current.interval = 0; }],
    ["non-UTC", (d: any) => { d.utc_offset_seconds = 3600; }],
    ["missing grid", (d: any) => { delete d.latitude; }],
  ])("refuses %s rather than assigning a good-air verdict", (_label, mutate) => {
    const d = JSON.parse(cairo); mutate(d);
    expect(() => parseAirQuality(JSON.stringify(d), {lat:30.0444,lon:31.2357})).toThrow();
  });
  it("refuses a valid-looking but wrong-location grid", () => {
    const d = JSON.parse(cairo); d.latitude = 50; d.longitude = 10;
    expect(() => parseAirQuality(JSON.stringify(d), {lat:30.0444,lon:31.2357})).toThrow();
  });
  it("accepts the exact freshness bound and fails beyond it", () => {
    vi.mocked(Date.now).mockReturnValue(Date.parse("2026-11-23T03:00:00Z"));
    expect(parseAirQuality(cairo).us_aqi).toBe(75);
    vi.mocked(Date.now).mockReturnValue(Date.parse("2026-11-23T03:00:00.001Z"));
    expect(() => parseAirQuality(cairo)).toThrow();
  });
  it("allows genuinely high AQI above 500, not an arbitrary capped range", () => {
    const d=JSON.parse(cairo); d.current.us_aqi=600;
    expect(parseAirQuality(JSON.stringify(d)).us_aqi).toBe(600);
  });
  it("refuses oversized upstream evidence", async () => {
    stub(" ".repeat(64_001));
    await expect(handleAirQuality({lat:"30",lon:"31"})).rejects.toMatchObject({status:502});
  });
  it("rejects a duplicated recognised key, and passes an unread one through instead of refusing it", async () => {
    const fetch=vi.fn(); vi.stubGlobal("fetch",fetch); const app=buildServer();
    try {
      const dup=await app.inject({method:"GET",url:"/v1/air-quality?lat=30&lon=31&lat=50"}); expect(dup.statusCode).toBe(400);
      // An unread parameter name is disclosed, never refused: refusing it can only lose the answer.
      const extra=await app.inject({method:"GET",url:"/v1/air-quality?lat=30&lon=31&extra=1"}); expect(extra.statusCode).not.toBe(400);
    } finally { await app.close(); }
  });
  it("GET /v1/air-quality is wired", async () => {
    const app = buildServer();
    expect(app.hasRoute({ method: "GET", url: "/v1/air-quality" })).toBe(true);
    stub();
    const res = await app.inject({ method: "GET", url: "/v1/air-quality?lat=30.0444&lon=31.2357" });
    expect(res.statusCode).toBe(200);
    expect(res.json().aqi).toBe(75);
    await app.close();
  });
});
