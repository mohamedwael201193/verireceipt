// The 255 field refused "ERCOT North Hub" with 422 UNSUPPORTED_ZONE while HB_NORTH was already serving a real
// ERCOT day-ahead price (verified live at 17b8323: 15.00 USD/MWh, verdict verified, source "ERCOT day-ahead SPP
// (public cdr html)"). The natural-name alias table carried MISO, CAISO and NYISO names and no ERCOT ones, so a
// place ERCOT actually publishes was refused because nobody could name it.
//
// These controls prove the hub names resolve through the same pipeline as every other natural name, that the
// canonical identifiers keep resolving, and that a name ERCOT does not publish still refuses. A storage-boundary
// sentinel proves recognition; no price is asserted here and no upstream is called.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";

const scratch = vi.hoisted(() => {
  const path = `/tmp/grid-ercot-names-${process.pid}-${Date.now()}.sqlite`;
  process.env.SQLITE_PATH = path;
  delete process.env.DATABASE_URL;
  return path;
});
vi.mock("../src/core/storage", async original => {
  const actual = await original<typeof import("../src/core/storage")>();
  return { ...actual, getGridPrice: vi.fn(actual.getGridPrice), saveReceipt: vi.fn(actual.saveReceipt) };
});
import { closeStorage, getGridPrice, saveReceipt } from "../src/core/storage";
import { handleGridPrice } from "../src/handlers/gridPrice";

const STOP = new Error("ercot-natural-name-storage-boundary");
const INTERVAL = "2026-12-23T10:00:00.000Z";

beforeEach(async () => {
  const actual = await vi.importActual<typeof import("../src/core/storage")>("../src/core/storage");
  vi.mocked(getGridPrice).mockReset().mockRejectedValue(STOP);
  vi.mocked(saveReceipt).mockReset().mockImplementation(actual.saveReceipt);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-23T08:30:00.000Z"));
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network disabled for ercot name controls")));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(async () => {
  await closeStorage();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(scratch + suffix, { force: true });
});

async function recognized(input: string, expected: string) {
  await expect(handleGridPrice({ node_or_zone: input, interval_start: INTERVAL })).rejects.toBe(STOP);
  expect(getGridPrice).toHaveBeenCalledTimes(1);
  // The zone is what this file is about. The interval is snapped to the market's own settlement window by the
  // handler (ERCOT answers hourly day-ahead, so a requested instant moves to its containing hour), and that
  // snapping is covered by the interval tests - asserting the exact instant here would test the window rule
  // rather than name resolution, and would fail for a reason this file does not claim to control.
  expect(getGridPrice).toHaveBeenCalledWith(expected, expect.any(String));
  expect(fetch).not.toHaveBeenCalled();
}

describe("ERCOT hub natural names", () => {
  // The exact spelling the 255 ask sent, plus the case and whitespace variants the existing normalisation
  // already folds for every other name.
  for (const s of [
    "ERCOT North Hub",
    "ercot north hub",
    "  ERCOT   North   Hub  ",
    "North Hub",
    "north hub",
  ]) {
    it(`serves ${JSON.stringify(s)} from HB_NORTH`, () => recognized(s, "HB_NORTH"));
  }
  for (const [name, hub] of [
    ["ERCOT South Hub", "HB_SOUTH"],
    ["ERCOT West Hub", "HB_WEST"],
    ["ERCOT Houston Hub", "HB_HOUSTON"],
    ["ERCOT Pan Hub", "HB_PAN"],
    ["south hub", "HB_SOUTH"],
    ["west hub", "HB_WEST"],
    ["houston hub", "HB_HOUSTON"],
    ["pan hub", "HB_PAN"],
  ] as const) {
    it(`serves ${JSON.stringify(name)} from ${hub}`, () => recognized(name, hub));
  }
  // The canonical identifiers keep resolving exactly as before.
  for (const zone of ["HB_NORTH", "HB_SOUTH", "HB_WEST", "HB_HOUSTON", "HB_PAN"]) {
    it(`still serves the canonical identifier ${zone}`, () => recognized(zone, zone));
    it(`still serves lowercase ${zone}`, () => recognized(zone.toLowerCase(), zone));
  }
});

describe("ERCOT names we do not publish still refuse", () => {
  // The alias table must not become a fuzzy matcher: a settlement point ERCOT does not publish, another
  // operator's hub phrase, and a service-territory phrase all keep their 422.
  for (const s of [
    "ERCOT Mars Hub",
    "MARS_ZONE",
    "HB_NOTREAL",
    "ERCOT North load zone",
    "PJM North Hub",
    "ERCOT panhandle service territory",
  ]) {
    it(`refuses ${JSON.stringify(s)} with UNSUPPORTED_ZONE`, async () => {
      await expect(handleGridPrice({ node_or_zone: s, interval_start: INTERVAL })).rejects.toMatchObject({
        code: "UNSUPPORTED_ZONE",
      });
      expect(getGridPrice).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });
  }
});

// THE FREE-TEXT PATH, which is the half the first version of this file missed. The alias table is used twice - as
// an exact key for node_or_zone and as a case-insensitive candidate over the question prose - and only the exact
// path was covered. The reviewer's two findings live here.
describe("free-text questions", () => {
  it("answers 'ERCOT North Hub price' at HB_NORTH instead of refusing it as ambiguous", async () => {
    await expect(
      handleGridPrice({ question: "What is the ERCOT North Hub day-ahead price?", interval_start: INTERVAL }),
    ).rejects.toBe(STOP);
    expect(getGridPrice).toHaveBeenCalledWith("HB_NORTH", expect.any(String));
  });

  it("keeps 'ERCOT day-ahead price' answering the hub average, as it did before the aliases", async () => {
    await expect(
      handleGridPrice({ question: "What is the ERCOT day-ahead price?", interval_start: INTERVAL }),
    ).rejects.toBe(STOP);
    expect(getGridPrice).toHaveBeenCalledWith("HB_HUBAVG", expect.any(String));
  });

  it("does not resolve an unpublished operator's hub phrase into an ERCOT hub", async () => {
    // Base answered this for a CAISO default, which was also wrong; what must not happen is HB_WEST, because the
    // served answer would then name a settlement point the caller never named.
    try {
      await handleGridPrice({ question: "What is the PJM West Hub day-ahead price?", interval_start: INTERVAL });
    } catch {
      // either a refusal or the storage sentinel; both are fine, the claim below is the one that matters
    }
    const served = vi.mocked(getGridPrice).mock.calls.map((c) => c[0]);
    expect(served).not.toContain("HB_WEST");
  });

  it("still resolves a bare hub phrase when nothing else claims it", async () => {
    await expect(
      handleGridPrice({ question: "What was the West Hub day-ahead price?", interval_start: INTERVAL }),
    ).rejects.toBe(STOP);
    expect(getGridPrice).toHaveBeenCalledWith("HB_WEST", expect.any(String));
  });
});
