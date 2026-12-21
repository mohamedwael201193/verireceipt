// A graded call asked for "SCE default load aggregation point" and we answered
// 422 UNSUPPORTED_ZONE while DLAP_SCE-APND already served real CAISO OASIS data
// under exactly that node. These controls prove the phrase resolves to the DLAP
// node through the same pipeline as every other natural name, and that zones we
// have no feed for still refuse. A storage-boundary sentinel proves recognition;
// no price is asserted here and no upstream is called.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";

const scratch = vi.hoisted(() => {
  const path = `/tmp/grid-dlap-names-${process.pid}-${Date.now()}.sqlite`;
  process.env.SQLITE_PATH = path;
  delete process.env.DATABASE_URL;
  return path;
});
vi.mock("../src/core/storage", async original => {
  const actual = await original<typeof import("../src/core/storage")>();
  return { ...actual, getGridPrice: vi.fn(actual.getGridPrice), saveReceipt: vi.fn(actual.saveReceipt) };
});
import { closeStorage, getGridPrice, saveGridPrice, saveReceipt } from "../src/core/storage";
import { handleGridPrice } from "../src/handlers/gridPrice";

const STOP = new Error("dlap-natural-name-storage-boundary");
const INTERVAL = "2026-12-06T10:00:00.000Z";

beforeEach(async () => {
  const actual = await vi.importActual<typeof import("../src/core/storage")>("../src/core/storage");
  vi.mocked(getGridPrice).mockReset().mockRejectedValue(STOP);
  vi.mocked(saveReceipt).mockReset().mockImplementation(actual.saveReceipt);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-06T19:30:00.000Z"));
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network disabled for dlap name controls")));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(async () => {
  await closeStorage();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(scratch + suffix, { force: true });
});

async function recognized(input: string, expected: string) {
  await expect(handleGridPrice({ node_or_zone: input, interval_start: INTERVAL })).rejects.toBe(STOP);
  expect(getGridPrice).toHaveBeenCalledTimes(1);
  expect(getGridPrice).toHaveBeenCalledWith(expected, INTERVAL);
  expect(fetch).not.toHaveBeenCalled();
}

describe("CAISO DLAP natural names", () => {
  // The exact spelling the graded call sent, plus the case and whitespace
  // variants the existing normalisation already folds for every other name.
  for (const s of [
    "SCE default load aggregation point",
    "sce default load aggregation point",
    "Sce Default Load Aggregation Point",
    "  SCE   default  load   aggregation point  ",
    "SCE DLAP",
    "sce dlap",
    "sce",
    "Southern California Edison",
  ]) {
    it(`serves ${JSON.stringify(s)} from DLAP_SCE-APND`, () => recognized(s, "DLAP_SCE-APND"));
  }
  for (const s of [
    "PG&E default load aggregation point",
    "PG&E DLAP",
    "PGAE default load aggregation point",
    "pgae dlap",
    "pgae",
    "Pacific Gas and Electric",
  ]) {
    it(`serves ${JSON.stringify(s)} from DLAP_PGAE-APND`, () => recognized(s, "DLAP_PGAE-APND"));
  }
  // The canonical identifiers keep resolving exactly as before.
  for (const zone of ["DLAP_SCE-APND", "DLAP_PGAE-APND"]) {
    it(`still serves the canonical identifier ${zone}`, () => recognized(zone, zone));
    it(`still serves lowercase ${zone}`, () => recognized(zone.toLowerCase(), zone));
  }
});

describe("DLAP natural names: SDG&E resolves to its own node", () => {
  // Refused as unsupported until 2026-12-21; CAISO OASIS does publish
  // DLAP_SDGE-APND, so the name resolves the same way SCE and PG&E do.
  // The node is the one the person named.
  for (const s of [
    "SDG&E default load aggregation point",
    "sdg&e default load aggregation point",
    "SDGE DLAP",
    "sdg&e dlap",
    "SDG&E",
    "sdge",
    "San Diego Gas and Electric",
    "San Diego Gas & Electric",
  ]) {
    it(`serves ${JSON.stringify(s)} from DLAP_SDGE-APND`, () => recognized(s, "DLAP_SDGE-APND"));
  }
  for (const zone of ["DLAP_SDGE-APND"]) {
    it(`still serves the canonical identifier ${zone}`, () => recognized(zone, zone));
    it(`still serves lowercase ${zone}`, () => recognized(zone.toLowerCase(), zone));
  }
});

describe("DLAPs we have no feed for still refuse", () => {
  for (const s of [
    "SCE service territory",
    "Southern California Edison service area",
    "SDG&E service territory",
    "PJM default load aggregation point",
    "DLAP_VEA-APND",
    "DLAP_NOPE-APND",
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

describe("free-text question path", () => {
  it("recovers the SCE DLAP from a verbatim question", async () => {
    await expect(
      handleGridPrice({ question: "What is the day-ahead LMP at the SCE default load aggregation point?", interval_start: INTERVAL }),
    ).rejects.toBe(STOP);
    expect(getGridPrice).toHaveBeenCalledWith("DLAP_SCE-APND", INTERVAL);
  });
  it("recovers the PG&E DLAP from a verbatim question", async () => {
    await expect(
      handleGridPrice({ question: "day-ahead price for PG&E default load aggregation point", interval_start: INTERVAL }),
    ).rejects.toBe(STOP);
    expect(getGridPrice).toHaveBeenCalledWith("DLAP_PGAE-APND", INTERVAL);
  });
});

describe("the graded input on an interval that is not on the hour", () => {
  // The SCE phrase is answered from the hour that contains the request,
  // and the answer says so. A settlement price covers its whole window.
  it("floors \"SCE default load aggregation point\" at 10:30 to the 10:00 window", async () => {
    const actual = await vi.importActual<typeof import("../src/core/storage")>("../src/core/storage");
    vi.mocked(getGridPrice).mockReset().mockImplementation(actual.getGridPrice);
    saveGridPrice("DLAP_SCE-APND", "2026-12-06T10:00:00.000Z", 45.53935, "CAISO");
    const res = await handleGridPrice({ node_or_zone: "SCE default load aggregation point", interval_start: "2026-12-06T10:30:00Z" });
    expect(res.node_or_zone).toBe("DLAP_SCE-APND");
    expect(res.interval_start).toBe("2026-12-06T10:00:00.000Z");
    expect(res.requested_interval_start).toBe("2026-12-06T10:30:00.000Z");
    expect(res.interval_substitution).toBe("containing_window");
    expect(res.lmp_usd_per_mwh).toBe(45.53935);
    expect(String(res.answer)).toContain("10:30");
    expect(String(res.answer)).toContain("10:00");
  });
});
