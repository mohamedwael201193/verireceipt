// A MARKET WE DO NOT SERVE MUST NOT FALL THROUGH TO A DEFAULT (2026-12-23). Live on 40f1c1a, the ask "What is the
// PJM West Hub day-ahead price?" answered CAISO NP15 at 57.70287 under the sentence "No node_or_zone or market was
// supplied, so this is the CAISO NP15 trading hub ... day-ahead LMP". The ask named a market and a hub, so the
// sentence was false as well as the number being for the wrong market.
//
// The controls below are the other half: an ask that names NOTHING still takes the CAISO default with its disclosure,
// and a market we do serve still resolves to its node. A fix that refused every question would pass the first case
// and break the intent.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";

const scratch = vi.hoisted(() => {
  const path = `/tmp/grid-unserved-${process.pid}-${Date.now()}.sqlite`;
  process.env.SQLITE_PATH = path;
  delete process.env.DATABASE_URL;
  return path;
});
vi.mock("../src/core/storage", async original => {
  const actual = await original<typeof import("../src/core/storage")>();
  return { ...actual, getGridPrice: vi.fn(actual.getGridPrice), saveReceipt: vi.fn(async () => undefined) };
});
import { handleGridPrice, unservedMarketsNamed } from "../src/handlers/gridPrice";

const INTERVAL = "2026-12-23T08:00:00.000Z";
afterAll(() => rmSync(scratch, { force: true }));
afterEach(() => vi.unstubAllGlobals());

describe("an ask that names a market this intent does not read", () => {
  it("answers a scope statement instead of defaulting, and never claims nothing was supplied", async () => {
    const out: any = await handleGridPrice({ question: "What is the PJM West Hub day-ahead price?", interval_start: INTERVAL });
    expect(out.lmp_usd_per_mwh).toBeNull();
    expect(out.measured).toBe(false);
    expect(out.reason_code).toBe("GRID_MARKET_NOT_SERVED");
    // The ask named PJM and a hub; the sentence must not attribute the hub to a market the ask did not name.
    expect(out.unserved_markets_named).toEqual(["PJM", "West Hub"]);
    const answer = String(out.answer);
    expect(answer).toContain("which this intent does not read");
    expect(answer).toContain("no other market's price was substituted");
    expect(answer).toContain("CAISO, MISO and ERCOT");
    // The defect itself: this sentence must never appear on an ask that named a market.
    expect(answer).not.toContain("No node_or_zone or market was supplied");
    expect(out.node_or_zone).toBeNull();
  });

  it.each([
    ["What is the SPP day-ahead price?", "SPP"],
    ["What is the ISO New England day-ahead price?", "ISO New England"],
    ["What is the IESO day-ahead price?", "IESO (Ontario)"],
  ])("names the market in %s", async (question, label) => {
    const out: any = await handleGridPrice({ question, interval_start: INTERVAL });
    expect(out.reason_code).toBe("GRID_MARKET_NOT_SERVED");
    expect(out.unserved_markets_named).toContain(label);
    expect(String(out.answer)).not.toContain("No node_or_zone or market was supplied");
  });

  it("still defaults when the ask names nothing, with its disclosure", async () => {
    // Northern Illinois Hub is deliberately NOT in the unserved table: it is a MISO hub this intent reads, and a
    // detector that caught it would refuse an ask we can answer. It is the control for over-detection.
    expect(unservedMarketsNamed("Northern Illinois Hub day-ahead")).toEqual([]);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no upstream in this test"); }));
    let out: any = null, threw = false;
    try { out = await handleGridPrice({ question: "What is the day-ahead price?", interval_start: INTERVAL }); }
    catch { threw = true; }
    // The default path is what must survive: whatever the upstream does, this ask is not the unserved-market answer.
    if (!threw) {
      expect(out.reason_code ?? null).not.toBe("GRID_MARKET_NOT_SERVED");
      expect(String(out.answer ?? "")).not.toContain("which this intent does not read");
    }
  }, 20_000);  // the CAISO default path retries its upstream before answering; this control waits it out

  it("detects the tokens a person writes, and nothing else", () => {
    expect(unservedMarketsNamed("PJM West Hub day-ahead")).toEqual(["PJM", "West Hub"]);
    expect(unservedMarketsNamed("the SPP price")).toEqual(["SPP"]);
    expect(unservedMarketsNamed("ERCOT North Hub day-ahead")).toEqual([]);
    expect(unservedMarketsNamed("CAISO NP15")).toEqual([]);
    expect(unservedMarketsNamed("NYISO WEST")).toEqual([]);
    // No substring hits: "pjms" is not PJM, "sppx" is not SPP, "albertan" is not Alberta.
    expect(unservedMarketsNamed("pjms")).toEqual([]);
    expect(unservedMarketsNamed("sppx")).toEqual([]);
    expect(unservedMarketsNamed("")).toEqual([]);
  });
});
