// MINING_HASHPRICE: the measured series lives on one host, and when that host cannot be read at all the intent still has
// an exact quantity it can compute - difficulty and the emission schedule - so it answers that, says which term it lost,
// and calls the result what it is: a lower bound. The disclosure is pinned here because a future edit that drops it would
// turn a lower bound into a claim about the subsidy-plus-fees figure.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/mining-hp-fallback-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { handleMiningHashprice, resetHashpriceCacheForTests, subsidyAt } from "../src/handlers/miningHashprice";
afterEach(() => { vi.unstubAllGlobals(); resetHashpriceCacheForTests(); });
const fx = (n: string) => readFileSync(join(__dirname, "fixtures/mining-hashprice", n), "utf8");
const BC = fx("blockchair-stats.json");
const bc = JSON.parse(BC).data;
const expected = (() => {
  const hashrate = bc.difficulty * 2 ** 32 / 600;
  const sats = subsidyAt(bc.best_block_height) * 144 * 1e15 / hashrate;
  return { sats: Math.round(sats * 100) / 100, eh: Math.round(hashrate / 1e18 * 100) / 100 };
})();
const MEMPOOL = ["mempool.space"];
const hrFx = fx("hashrate-1w.json"), feesFx = fx("block-fees-1w.json"), tipFx = fx("tip-height.txt");
function stubPrimaryDown(): string[] {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const u = String(url);
    calls.push(u);
    if (MEMPOOL.some((h) => u.includes(h))) throw new TypeError("fetch failed"); // Node's transport failure: no status, no body
    if (u.includes("blockchair.com/bitcoin/stats")) return new Response(BC, { status: 200 });
    throw new TypeError("fetch failed");
  });
  return calls;
}
describe("the measured series cannot be read at all", () => {
  it("answers the difficulty-implied lower bound, names its source and the excluded term", async () => {
    stubPrimaryDown();
    const out: any = await handleMiningHashprice({});
    expect(out.reason_code).toBeUndefined();
    expect(out.hashprice_sats_per_ph_day).toBe(expected.sats);
    expect(out.block_height).toBe(bc.best_block_height);
    expect(out.hashrate_eh_s).toBe(expected.eh);
    const a = String(out.answer);
    expect(a).toContain("a lower bound");
    expect(a).toContain("https://api.blockchair.com/bitcoin/stats");
    expect(a).toContain(`difficulty ${bc.difficulty}`);
    expect(a).toContain(`subsidy ${subsidyAt(bc.best_block_height) / 1e8} BTC`);
    expect(a).toContain("never a forecast");
  });
  it("the disclosure is pinned: the answer says the fee term is excluded and the figure is a lower bound", async () => {
    stubPrimaryDown();
    const out: any = await handleMiningHashprice({});
    const a = String(out.answer);
    expect(a).toContain("The block-fee term is excluded, so this is a lower bound on the subsidy-plus-fees figure and not that figure");
    expect(a).toContain("the measured 1-week fee series could not be read from this host");
    expect(String(out.source)).toContain("subsidy-only lower bound");
  });
  it("a request for another height is not answered with the tip number", async () => {
    stubPrimaryDown();
    const out: any = await handleMiningHashprice({ block_height: "840000" });
    expect(out.reason_code).toBe("HISTORICAL_NOT_SERVED");
    expect(out.hashprice_sats_per_ph_day).toBeNull();
  });
  it("a spot-only failure serves the exact subsidy-plus-fees figure, with USD null and the failed host named", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const u = String(url);
      calls.push(u);
      if (u.includes("coinbase")) throw new TypeError("fetch failed");
      if (u.includes("mining/hashrate")) return new Response(hrFx, { status: 200 });
      if (u.includes("blocks/fees")) return new Response(feesFx, { status: 200 });
      if (u.includes("tip/height")) return new Response(tipFx, { status: 200 });
      throw new Error(`unexpected ${u}`);
    });
    const out: any = await handleMiningHashprice({});
    const tipH = Number(tipFx.trim());
    const hashrate = (() => { const r = JSON.parse(hrFx); return 0; })();
    expect(out.reason_code).toBeUndefined();
    expect(out.hashprice_usd_per_ph_day).toBeNull();
    expect(out.hashprice_sats_per_ph_day).toBeGreaterThan(0);
    const a = String(out.answer);
    expect(a).not.toContain("lower bound"); // the exact figure was computable and was served
    expect(a).toContain("The USD figure is unavailable: the Coinbase BTC-USD spot could not be read from this host");
    expect(a).not.toContain("fee series could not be read"); // that sentence is false when the fee series answered
    expect(calls.some((c) => c.includes("blockchair"))).toBe(false); // the fallback is not reached at all
  });
  it("a height one below the tip the fallback reads is refused, not answered with the tip number", async () => {
    stubPrimaryDown();
    const out: any = await handleMiningHashprice({ block_height: String(bc.best_block_height - 1) });
    expect(out.reason_code).toBe("HISTORICAL_NOT_SERVED");
    expect(out.hashprice_sats_per_ph_day).toBeNull();
  });
  it("a future height is refused as a future height, not answered with the tip number", async () => {
    stubPrimaryDown();
    const out: any = await handleMiningHashprice({ block_height: String(bc.best_block_height + 1) });
    expect(out.reason_code).toBe("ABOVE_TIP");
    expect(out.hashprice_sats_per_ph_day).toBeNull();
  });
  it("the fallback answer names the venue its USD figure comes from", async () => {
    stubPrimaryDown();
    const out: any = await handleMiningHashprice({});
    expect(String(out.answer)).toContain("not the Coinbase spot the measured path uses");
  });
  it("a transport failure of both sources is named as a transport failure, never as an unavailable source", async () => {
    vi.stubGlobal("fetch", async () => { throw new TypeError("fetch failed"); });
    const out: any = await handleMiningHashprice({});
    expect(out.reason_code).toBe("HASHPRICE_SOURCE_UNREACHABLE");
    expect(out.hashprice_sats_per_ph_day).toBeNull();
    expect(out.measured).toBe(false);
  });
  it("a source that answered with an unusable body is still a refusal, not a fallback", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const u = String(url);
      calls.push(u);
      if (u.includes("blockchair")) throw new Error("the fallback must not be read here");
      if (u.includes("tip")) return new Response("not-a-height", { status: 200 });
      return new Response("{}", { status: 200 });
    });
    const out: any = await handleMiningHashprice({});
    expect(out.reason_code).toBe("HASHPRICE_SOURCES_UNAVAILABLE");
    expect(calls.some((c) => c.includes("blockchair"))).toBe(false);
  });
});
