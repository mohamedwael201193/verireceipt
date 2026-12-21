// The node may be named under `node_or_zone` or under `node`.
//
// The intent registry's own asks name the settlement point as `node`, and the
// handler read only `node_or_zone`: `iso=CAISO&node=TH_SP15_GEN-APND` was
// answered about TH_NP15_GEN-APND with a disclosure that no CAISO node was
// named, and `iso=NYISO&node=N.Y.C.` answered "no price was measured,
// node_or_zone was not supplied". The same values under node_or_zone resolve
// correctly, so the two spellings are one request and must answer alike.
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const tmpDir = mkdtempSync(join(tmpdir(), "grid-node-param-"));
process.env.SQLITE_PATH = join(tmpDir, "test.sqlite");
afterAll(() => { rmSync(tmpDir, { recursive: true, force: true }); });

import { saveGridPrice } from "../src/core/db";
import { handleGridPrice } from "../src/handlers/gridPrice";

const INTERVAL = "2026-12-20T00:00:00.000Z";

describe("GRID node parameter", () => {
  it("node= answers the same node and price as node_or_zone= for a CAISO hub", async () => {
    saveGridPrice("TH_SP15_GEN-APND", INTERVAL, 43.42324, "CAISO", new Date().toISOString(), "test://oasis");
    const viaNodeOrZone = await handleGridPrice({ node_or_zone: "TH_SP15_GEN-APND", interval_start: INTERVAL });
    const viaNode = await handleGridPrice({ node: "TH_SP15_GEN-APND", interval_start: INTERVAL });
    // The failure this replaces: a different hub's price, disclosed as a default.
    expect(viaNode.node_or_zone).toBe("TH_SP15_GEN-APND");
    expect(viaNode.node_or_zone).toBe(viaNodeOrZone.node_or_zone);
    expect(viaNode.lmp_usd_per_mwh).toBe(43.42324);
    expect(viaNode.lmp_usd_per_mwh).toBe(viaNodeOrZone.lmp_usd_per_mwh);
    expect(String(viaNode.answer)).not.toContain("named no CAISO pricing node");
    expect(String(viaNode.answer)).toContain("TH_SP15_GEN-APND");
  });

  it("node= resolves a NYISO zone instead of reporting that no node was supplied", async () => {
    saveGridPrice("N.Y.C.", INTERVAL, 33.92, "NYISO", new Date().toISOString(), "test://mis");
    const res = await handleGridPrice({ iso: "NYISO", node: "N.Y.C.", interval_start: INTERVAL });
    expect(res.node_or_zone).toBe("N.Y.C.");
    expect(res.lmp_usd_per_mwh).toBe(33.92);
    // The failure this replaces: a null price and a "node_or_zone was not supplied" sentence.
    expect(res.lmp_usd_per_mwh).not.toBeNull();
    expect(String(res.answer)).not.toContain("node_or_zone was not supplied");
  });

  it("a word problem carried in node= is answered as a word problem", async () => {
    const ask = "Grid power price on 2026-12-20: day-ahead prices for a grid region over 4 hours are [88, 92, 140, 97] GBP/MWh. What is the peak price in GBP/MWh? Give price_gbp_mwh as a number.";
    const res = await handleGridPrice({ node: ask, interval_start: INTERVAL });
    expect(res.price_gbp_mwh).toBe(140);
    expect(res.currency).toBe("GBP");
  });

  it("node_or_zone still wins when both are sent, so nothing silently changes for existing callers", async () => {
    saveGridPrice("TH_ZP26_GEN-APND", INTERVAL, 51.5, "CAISO", new Date().toISOString(), "test://oasis");
    saveGridPrice("TH_SP15_GEN-APND", INTERVAL, 43.42324, "CAISO", new Date().toISOString(), "test://oasis");
    const res = await handleGridPrice({ node_or_zone: "TH_ZP26_GEN-APND", node: "TH_SP15_GEN-APND", interval_start: INTERVAL });
    expect(res.node_or_zone).toBe("TH_ZP26_GEN-APND");
    expect(res.lmp_usd_per_mwh).toBe(51.5);
  });
});
