// GRID_POWER_PRICE_GENERAL: a request that names the market and no node.
//
// /v1/grid-price used to answer 400 INVALID_NODE for that shape. It is a shape
// callers send, so it is read: a market with one conventional primary hub is
// answered for that hub through the existing system-request path, whose answer
// states the node and why; a market with several hubs is answered with the
// accepted nodes and no value, because a price from a node the caller did not
// name is a different measurement. No test here contacts an upstream.
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const dir = mkdtempSync("/tmp/grid-node-shape-");
process.env.SQLITE_PATH = join(dir, "receipts.sqlite");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
import {
  CAISO_SYSTEM_NODE,
  handleGridPrice,
  resolveGridMarketOnlyNode,
} from "../src/handlers/gridPrice";
import { getDb } from "../src/core/db";

function receiptCount(): number {
  return (getDb().prepare("SELECT COUNT(*) AS n FROM miner_receipts").get() as { n: number }).n;
}

describe("a market with one conventional primary hub resolves to that hub", () => {
  it.each([
    ["CAISO", CAISO_SYSTEM_NODE],
    ["caiso iso", CAISO_SYSTEM_NODE],
    ["California ISO", CAISO_SYSTEM_NODE],
    ["MISO", "ILLINOIS.HUB"],
    ["Midcontinent ISO", "ILLINOIS.HUB"],
    ["ERCOT", "HB_HUBAVG"],
    ["ERCOT ISO", "HB_HUBAVG"],
  ])("%s resolves to %s", (market, node) => {
    const r = resolveGridMarketOnlyNode(market);
    expect(r).toMatchObject({ kind: "primary", node });
  });

  it("the handler reads the hub instead of refusing: the request reaches the interval stage", async () => {
    const r = await handleGridPrice({ market: "CAISO" });
    // No node_or_zone was sent, so nothing is priced here; what matters is that
    // the market-only shape is read rather than refused with INVALID_NODE.
    expect(r.reason_code).toBe("MISSING_PARAM");
    expect(r.missing_field).toBe("interval_start");
    expect(r.node_or_zone).toBe("caiso");
    expect(r.lmp_usd_per_mwh).toBeNull();
  });
});

describe("a market with several hubs is answered with the accepted nodes", () => {
  it("Elering names its four zones and claims no value", async () => {
    const before = receiptCount();
    const r = await handleGridPrice({ market: "Elering", interval_start: "2026-12-05T05:00:00Z" });
    expect(r.reason_code).toBe("INVALID_NODE");
    expect(r.lmp_usd_per_mwh).toBeNull();
    expect(r.node_or_zone).toBeNull();
    expect(r.measured).toBe(false);
    expect(r.receipt_stored).toBe(false);
    expect(r.verdict).toBe("unverified");
    expect(r.confidence).toBe(0);
    expect((r.receipt as Record<string, unknown>).audit_url).toBeUndefined();
    const nodes = (r.accepted_nodes as { node: string }[]).map((z) => z.node);
    expect(nodes.sort()).toEqual(["EE", "FI", "LT", "LV"]);
    expect(String(r.answer)).toContain(
      'No price was measured: market "Elering" covers more than one settlement node and node_or_zone was not supplied, so no single node was read; accepted nodes for this market: EE (Elering EE), FI (Elering FI), LV (Elering LV), LT (Elering LT). lmp_usd_per_mwh is null (not zero), no node was substituted, and no receipt was written for this answer.',
    );
    expect(receiptCount()).toBe(before);
  });

  it("NYISO names every zone it covers", async () => {
    const r = await handleGridPrice({ market: "NYISO", interval_start: "2026-12-05T05:00:00Z" });
    expect(r.reason_code).toBe("INVALID_NODE");
    const nodes = (r.accepted_nodes as { node: string }[]).map((z) => z.node);
    expect(nodes).toContain("ZONE_A");
    expect(nodes).toContain("ZONE_K");
    expect(nodes).toContain("WEST");
    expect(nodes.length).toBeGreaterThan(10);
  });
});

describe("a market this intent does not read, and no field at all", () => {
  it("names the accepted markets and claims nothing", async () => {
    const r = await handleGridPrice({ market: "nordpool" });
    expect(r.reason_code).toBe("INVALID_NODE");
    expect(r.accepted_nodes).toEqual([]);
    expect(String(r.answer)).toContain("is not one this intent reads and node_or_zone was not supplied, so no node was read");
    expect(r.lmp_usd_per_mwh).toBeNull();
  });

  it("neither node nor market is answered with the field named", async () => {
    const before = receiptCount();
    const r = await handleGridPrice({});
    expect(r.reason_code).toBe("MISSING_PARAM");
    expect(r.missing_field).toBe("node_or_zone");
    expect(r.accepted_names).toEqual(["node_or_zone", "market", "market_area", "iso", "market_name"]);
    expect(r.receipt_stored).toBe(false);
    expect(receiptCount()).toBe(before);
  });
});
