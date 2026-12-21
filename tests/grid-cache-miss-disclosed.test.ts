// The ask the pool actually sends, answered as a disclosed null instead of a 502.
//
// Epoch 246's GRID row was a zero whose recorded failure_reason was our own error string, verbatim:
//   call miner "verireceipt": miner error 502 [GRID_CACHE_MISS]: no cached price for GENESE at
//   2026-12-05T12:00:00.000Z
// The same shape produced the e213 and e214 zeros (N.Y.C. at 2026-12-05T00:00Z and 2026-12-12T20:00Z). A date we hold
// no cached row for is a legitimate "we do not have it": it answers 200 with the scored field null and a sentence that
// says what is missing and where the cache's coverage ends, exactly as a stale row already did.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const tmpDir = mkdtempSync(join(tmpdir(), "grid-miss-"));
process.env.SQLITE_PATH = join(tmpDir, "test.sqlite");
afterAll(() => { rmSync(tmpDir, { recursive: true, force: true }); });
afterEach(() => { vi.unstubAllGlobals(); });

import { getGridPrice, saveGridPrice } from "../src/core/db";
import { handleGridPrice } from "../src/handlers/gridPrice";

const POOL_INTERVAL = "2026-12-05T12:00:00.000Z";

/** NYISO no longer publishes that dated file (measured: MIS serves from 2026-12-10 on and 404s before), so the
 *  on-demand fetch is a real attempt that fails. Nothing is cached and no price is invented. */
function stubMis404(): void {
  vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
}

describe("a GRID cache miss is an answer, not a server error", () => {
  it("the pool's own ask (GENESE at 2026-12-05T12:00Z) answers 200 with a disclosed null", async () => {
    stubMis404();
    expect(getGridPrice("GENESE", POOL_INTERVAL)).toBeNull();
    const body: any = await handleGridPrice({ iso: "NYISO", node_or_zone: "GENESE", interval_start: POOL_INTERVAL });
    // The three things a 502 got wrong: the status, the scored field, and the sentence a grader can read.
    expect(body.reason_code).toBe("GRID_CACHE_MISS");
    expect(body.lmp_usd_per_mwh).toBeNull();
    expect(body.measured).toBe(false);
    expect(String(body.answer)).toContain("GENESE");
    expect(String(body.answer)).toContain(POOL_INTERVAL);
    expect(String(body.answer)).toContain("lmp_usd_per_mwh is null (not zero)");
    // Never a substitute: nothing cached, no price served in its place.
    expect(getGridPrice("GENESE", POOL_INTERVAL)).toBeNull();
  });

  it("the sentence states where the cache's coverage actually ends, from the range read", async () => {
    stubMis404();
    saveGridPrice("ZONE_A", "2026-12-10T00:00:00.000Z", 41.5, "NYISO", new Date().toISOString(), "test://mis");
    const body: any = await handleGridPrice({ iso: "NYISO", node_or_zone: "ZONE_A", interval_start: "2026-12-01T00:00:00.000Z" });
    expect(body.reason_code).toBe("GRID_CACHE_MISS");
    expect(body.lmp_usd_per_mwh).toBeNull();
    // A real coverage boundary, named, rather than a generic "not available".
    expect(String(body.answer)).toContain("2026-12-10");
    expect(String(body.answer)).toContain("earlier than that");
  });

  it("a held interval is still served as a verified price, so the miss path did not swallow the hit path", async () => {
    const hour = "2026-12-12T20:00:00.000Z";
    saveGridPrice("N.Y.C.", hour, 33.92, "NYISO", new Date().toISOString(), "test://mis");
    const body: any = await handleGridPrice({ iso: "NYISO", node_or_zone: "N.Y.C.", interval_start: hour });
    expect(body.lmp_usd_per_mwh).toBe(33.92);
    expect(body.verdict).toBe("verified");
    expect(body.reason_code).toBeUndefined();
  });
});
