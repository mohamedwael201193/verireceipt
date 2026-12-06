import {resetFlightSourcesForTests} from '../src/handlers/flightStatus';
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/travel-disruption-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { resetFlightSourcesForTests();vi.unstubAllGlobals(); });
import { handleTravelDisruption, parseNasStatus } from "../src/handlers/travelDisruption";
import { buildServer } from "../src/server";
import { getReceiptEvidence } from "../src/core/storage";
import { sha256Hex } from "../src/core/receipt";
// Real FAA NAS status snapshot retrieved 2026-11-23 (the feed ignores its
// airport parameter; filtering is local). Contains: LGA ground delay
// program "low visibility" avg 2h19m, SAN arrival/departure delay
// "VOL:Compacted Demand" 16-30 min, LAX airport closure (NOTAM-style).
const nas = readFileSync(join(__dirname, "fixtures/travel-disruption/faa-nas-status-snapshot.xml"), "utf8");
function stub(body: string | "ERR" = nas): void {
  vi.stubGlobal("fetch", async () => {
    if (body === "ERR") throw new Error("test outage");
    return new Response(body, { status: 200 });
  });
}
describe("TRAVEL_DISRUPTION_GENERAL", () => {
  it("requires input and refuses flight numbers without dated origin evidence", async () => {
    await expect(handleTravelDisruption({})).rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
    vi.stubGlobal("fetch",vi.fn());expect(await handleTravelDisruption({route_or_flight:"UA123"})).toMatchObject({disrupted:null,verdict:"unverified"});

  });
  it("a failed receipt write answers a limitation at the boundary that names no source", async () => {
    stub();
    const storage = await import("../src/core/storage");
    const spy = vi.spyOn(storage, "saveReceipt").mockRejectedValueOnce(new Error("disk full"));
    try {
      const out: any = await handleTravelDisruption({ route_or_flight: "LGA-SAN" });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(out).not.toHaveProperty("status", "500");
      expect(out).not.toHaveProperty("code");
      expect(out.reason_code).toBe("RECEIPT_PERSIST_FAILED");
      expect(out.measured).toBe(false);
      expect(out.disrupted).toBeNull();
      expect(out.airport_statuses).toBeNull();
      expect(out.receipt_stored).toBe(false);
      expect(out.receipt?.receipt_id).toBeUndefined();
      expect(out.verdict).toBe("unverified");
      // The FAA feed answered; naming it for our failed write would report an outage we did not have.
      for (const field of ["answer", "reason", "source"]) expect(String(out[field])).not.toMatch(/faa|nas|aviationweather/i);
      expect(String(out.answer)).toMatch(/^No value is claimed/);
      expect(String(out.answer)).toContain("not false");
      expect(JSON.stringify(out)).not.toContain("disk full");
    } finally { spy.mockRestore(); }
  });

  it("parses the real snapshot: ground delay program, arr/dep delay, closure", () => {
    const lga = parseNasStatus(nas, "LGA");
    expect(lga.entries.some((e) => e.kind === "ground delay program" && /low visibility/i.test(e.reason))).toBe(true);
    const san = parseNasStatus(nas, "SAN");
    expect(san.entries.some((e) => e.kind === "arrival/departure delay" && /Compacted Demand/.test(e.reason))).toBe(true);
    const lax = parseNasStatus(nas, "LAX");
    expect(lax.entries.some((e) => e.kind === "airport closure")).toBe(false);
    expect(lax.excluded_closures).toHaveLength(1);
  });
  it("a disrupted airport reports status, delay minutes and reason, airport-level only", async () => {
    stub();
    const result = await handleTravelDisruption({ route_or_flight: "lga" });
    expect(result.disrupted).toBe(true);
    expect(String(result.status)).toContain("ground delay program");
    expect(result.delay_minutes).toBe(139); // 2 hours and 19 minutes
    const ans = String(result.answer);
    expect(ans).toContain("airport-level FAA status, not flight-level tracking");
    expect(result.receipt).toMatchObject({ intent: "TRAVEL_DISRUPTION_GENERAL" });
  });
  it("an airport without entries is undisrupted and never claimed normal", async () => {
    stub();
    const result = await handleTravelDisruption({ route_or_flight: "PIT" });
    expect(result.disrupted).toBe(false);
    expect(result.delay_minutes).toBeNull();
    const ans = String(result.answer);
    expect(ans).toContain("no active FAA-listed disruption");
    expect(ans).toContain("not flight-level tracking");
    expect(ans).toContain("not claimed normal");
  });
  it("outage is an honest 502 and a non-NAS body a 422", async () => {
    stub("ERR");
    await expect(handleTravelDisruption({ route_or_flight: "LGA" })).rejects.toMatchObject({ status: 502, code: "FAA_UNREACHABLE" });
    vi.unstubAllGlobals();
    stub("<html>error page</html>");
    await expect(handleTravelDisruption({ route_or_flight: "LGA" })).rejects.toMatchObject({ status: 422, code: "NO_USABLE_STATUS" });
  });
  it("receipt evidence round-trips and discloses the input narrowing", async () => {
    stub();
    const result = await handleTravelDisruption({ route_or_flight: "LGA" });
    const receipt = result.receipt as { receipt_id: string; raw_response_sha256: string };
    const stored = await getReceiptEvidence(receipt.receipt_id);
    if (!stored.evidence) throw new Error("missing evidence");
    expect(sha256Hex(stored.evidence)).toBe(receipt.raw_response_sha256);
    const ev = String(stored.evidence);
    expect(ev).toContain("input_narrowing");
    expect(ev).toContain("never flight-level tracking");
  });
  it("GET /v1/travel-disruption is wired", async () => {
    const app = buildServer();
    expect(app.hasRoute({ method: "GET", url: "/v1/travel-disruption" })).toBe(true);
    await app.close();
  });
});

describe("A1 airport names via the bundled list", () => {
  it("a listed airport name resolves with disclosure", async () => {
    stub();
    const result = await handleTravelDisruption({ route_or_flight: "Los Angeles" });
    expect(result.route_or_flight).toBe("LAX");
    expect(String(result.answer)).toContain('"Los Angeles" resolved to LAX (Los Angeles Intl) via the bundled airport list');
    const rc = result.receipt as { receipt_id: string };
    const ev = await getReceiptEvidence(rc.receipt_id);
    const parsed = JSON.parse(ev.evidence!) as { name_resolution: { input: string; resolved_to: string } };
    expect(parsed.name_resolution.input).toBe("Los Angeles");
    expect(parsed.name_resolution.resolved_to).toBe("LAX");
  });

  it("a disrupted airport reached by name keeps status and reason", async () => {
    stub();
    const result = await handleTravelDisruption({ route_or_flight: "LaGuardia" });
    expect(result.route_or_flight).toBe("LGA");
    expect(result.disrupted).toBe(true);
    expect(String(result.status)).toContain("ground delay program");
  });

  it('metro city checks all airports and unrecognized name stays unknown',async()=>{
    stub();const out=await handleTravelDisruption({route_or_flight:'New York'});expect((out.airport_statuses as any[]).map(s=>s.airport)).toEqual(['JFK','LGA','EWR']);expect(out.disrupted).toBe(true);
    expect(await handleTravelDisruption({route_or_flight:'Springfield'})).toMatchObject({disrupted:null,verdict:'unverified'});
  });

  it("a 3-letter code still answers directly with no resolution disclosure", async () => {
    stub();
    const result = await handleTravelDisruption({ route_or_flight: "LAX" });
    expect(result.route_or_flight).toBe("LAX");
    expect(String(result.answer)).not.toContain("resolved to");
    const rc = result.receipt as { receipt_id: string };
    const ev = await getReceiptEvidence(rc.receipt_id);
    const parsed = JSON.parse(ev.evidence!) as { name_resolution: string };
    expect(parsed.name_resolution).toBe("not used (3-letter code given directly)");
  });
});

describe('two-airport route status',()=>{
 it.each(['LGA to SAN','LGA-SAN','LGA/SAN','LaGuardia to San Diego'])('checks both exact endpoints from one real snapshot: %s',async(route_or_flight)=>{
  const f=vi.fn(async()=>new Response(nas));vi.stubGlobal('fetch',f);
  const out=await handleTravelDisruption({route_or_flight});expect(out.disrupted).toBe(true);expect(out.route_or_flight).toBe('LGA-SAN');
  const statuses=out.airport_statuses as any[];expect(statuses.map(s=>s.airport)).toEqual(['LGA','SAN']);expect(statuses.every(s=>s.disrupted)).toBe(true);
  expect(out.delay_minutes).toBe(139);expect(String(out.delay_semantics)).toContain('not route or flight delay');expect(f).toHaveBeenCalledTimes(1);
  const r=out.receipt as any;const stored=await getReceiptEvidence(r.receipt_id);expect(sha256Hex(stored.evidence!)).toBe(r.raw_response_sha256);
  expect(JSON.parse(stored.evidence!).raw_bodies.nas_status).toBe(nas);
 });
 it('destination disruption counts even when origin has none, and both negatives remain absence only',async()=>{
  stub();const out=await handleTravelDisruption({route_or_flight:'PIT-LGA'});expect(out.disrupted).toBe(true);expect((out.airport_statuses as any[])[0].disrupted).toBe(false);expect((out.airport_statuses as any[])[1].disrupted).toBe(true);
  const negative=await handleTravelDisruption({route_or_flight:'PIT-JFK'});expect(negative.disrupted).toBe(false);expect(negative.delay_minutes).toBeNull();expect(String(negative.answer)).toContain('not claimed normal');
 });
 it.each(['New York to LAX','LGA to Washington'])('expands metro endpoints and checks one snapshot: %s',async route_or_flight=>{
  const f=vi.fn(async()=>new Response(nas));vi.stubGlobal('fetch',f);const out=await handleTravelDisruption({route_or_flight});expect(out.disrupted).toBe(true);expect((out.airport_statuses as any[]).length).toBeGreaterThan(2);expect(f).toHaveBeenCalledOnce();
 });
 it.each(['UA123','LGA-JFK-LAX','LGA/JFK/LAX','LGA to Springfield'])('unsupported flight/multi-hop/unknown endpoint never guesses clean: %s',async route_or_flight=>{
  const f=vi.fn();vi.stubGlobal('fetch',f);expect(await handleTravelDisruption({route_or_flight})).toMatchObject({disrupted:null,verdict:'unverified'});if(/^[A-Za-z]{2,3}\s*\d{1,4}[A-Za-z]?$/.test(route_or_flight))expect(f.mock.calls.length).toBeGreaterThan(0);else expect(f).not.toHaveBeenCalled();
 });
});

describe('flight number with explicitly supplied airport route',()=>{
 it.each(['UA123 LGA-SFO','ua 123 LGA to SFO','UA123 LGA/SFO'])('%s observes only supplied airports, never claims a flight lookup',async route_or_flight=>{stub();const out=await handleTravelDisruption({route_or_flight});expect(out).toMatchObject({route_or_flight:'LGA-SFO',disrupted:null,airport_disrupted:true,disruption_scope:'FAA airport-level only, not the flight',flight_context:{route_binding:'caller-supplied, not independently verified',flight_level_status:null,flight_level_data_available:false}});expect(out.answer).toContain('Flight-level data not available');expect(out.answer).toContain('not a verified route for the flight number');const receipt=out.receipt as any;const stored=await getReceiptEvidence(receipt.receipt_id);expect(sha256Hex(stored.evidence!)).toBe(receipt.raw_response_sha256);expect(JSON.parse(Buffer.from(stored.evidence!).toString()).flight_context).toEqual(out.flight_context);});
 it.each(['UA123','UA123 SFO','UA123 mystery route'])('%s never guesses the dated flight route or a clean flight status',async route_or_flight=>{const f=vi.fn();vi.stubGlobal('fetch',f);expect(await handleTravelDisruption({route_or_flight})).toMatchObject({disrupted:null,verdict:'unverified'});if(/^[A-Za-z]{2,3}\s*\d{1,4}[A-Za-z]?$/.test(route_or_flight))expect(f.mock.calls.length).toBeGreaterThan(0);else expect(f).not.toHaveBeenCalled();});
 it('airport-only response remains independent of flight number',async()=>{stub();const out=await handleTravelDisruption({route_or_flight:'SFO-SEA'});expect(out.flight_context).toBeNull();expect(out.answer).not.toContain('caller supplied');});
});
