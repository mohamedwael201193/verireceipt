import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/mining-hp-shapes-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); resetHashpriceCacheForTests(); state.failSave = false; });

const state = vi.hoisted(() => ({ failSave: false }));
vi.mock("../src/core/storage", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    saveReceipt: async (r: unknown, e: string) => {
      if (state.failSave) throw new Error("disk full");
      return (actual.saveReceipt as (a: unknown, b: string) => Promise<void>)(r, e);
    },
  };
});
import { handleMiningHashprice, parseBlockHeight, resetHashpriceCacheForTests } from "../src/handlers/miningHashprice";
import { buildServer } from "../src/server";

const fx = (n: string) => readFileSync(join(__dirname, "fixtures/mining-hashprice", n), "utf8");
const hr = fx("hashrate-1w.json"), fees = fx("block-fees-1w.json"), tip = fx("tip-height.txt"), spot = fx("coinbase-btc-spot.json");
const S = (r: string) => `No value was measured: ${r}. No result is claimed, and no receipt was written for this answer.`;
const NOTHING = { hashprice_sats_per_ph_day: null, block_height: null, hashrate_eh_s: null, hashprice_usd_per_ph_day: null, measured: false, verdict: "unverified", confidence: 0 };

function current(): void {
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    const body = u.includes("hashrate") ? hr : u.includes("fees") ? fees : u.includes("tip") ? tip : spot;
    return new Response(body, { status: 200 });
  });
}
function block840000(hashBody?: string): void {
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    return new Response(
      u.includes("tip/height") ? tip
        : u.includes("block-height") ? (hashBody ?? fx("block-840000-hash.txt"))
        : u.includes("historical-price") ? fx("block-840000-price.json")
        : fx("block-840000.json"),
    );
  });
}

describe("MINING_HASHPRICE answers 200 with nothing measured", () => {
  it("a block height it cannot read", async () => {
    for (const bad of ["-1", "abc", "84,00", "840000.5", "1000000001"]) {
      const out = await handleMiningHashprice({ block_height: bad });
      expect(out.answer).toBe(S("the block height could not be read as a whole number of blocks, so no hashprice was measured; send a decimal integer such as 840000"));
      expect(out).toMatchObject({ ...NOTHING, reason_code: "UNREADABLE_HEIGHT", receipt_stored: false });
    }
  });

  it("a height above the observed tip", async () => {
    current();
    const out = await handleMiningHashprice({ block_height: "999999999" });
    expect(out.answer).toBe(S("height 999999999 is above observed tip 977127; no future block hashprice is asserted"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "ABOVE_TIP" });
  });

  it("a historical block whose hash or price cannot be read", async () => {
    block840000("not-a-hash");
    const out = await handleMiningHashprice({ block_height: "840000" });
    expect(out.answer).toBe(S("the historical block or its USD price could not be read for that height, so no hashprice was measured"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "HISTORICAL_UNAVAILABLE" });
  });

  it("sources that cannot be read", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    const out = await handleMiningHashprice({});
    expect(out.answer).toBe(S("one or more measured inputs could not be read within the time budget, so no hashprice was measured"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "HASHPRICE_SOURCES_UNAVAILABLE" });
  });

  it("a computation outside the contract range", async () => {
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      return new Response(
        u.includes("tip/height") ? tip
          : u.includes("block-height") ? fx("block-100000-hash.txt")
          : u.includes("historical-price") ? fx("block-100000-price.json")
          : fx("block-100000.json"),
      );
    });
    const out = await handleMiningHashprice({ block_height: "100000" });
    expect(out.answer).toBe(S("the computed hashprice falls outside the contract range of 1 to 1,000,000,000 sats per PH per day, so nothing is claimed"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "OUT_OF_CONTRACT_RANGE" });
  });

  it("an answer that cannot be evidenced", async () => {
    state.failSave = true;
    current();
    const out = await handleMiningHashprice({});
    expect(out.answer).toBe(S("the hashprice could not be evidenced because the receipt could not be stored, so no result is claimed"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "RECEIPT_PERSIST_FAILED" });
  });

  it("an unexpected fault logs a closed label with no input and still answers", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hostile = { get block_height(): string { throw new TypeError("boom 4242424242424242"); } } as unknown as Record<string, string | undefined>;
    const out = await handleMiningHashprice(hostile);
    expect(out.answer).toBe(S("the hashprice read could not be completed, so no hashprice was measured"));
    expect(out).toMatchObject({ ...NOTHING, reason_code: "HASHPRICE_UNAVAILABLE" });
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.map((l) => JSON.parse(l))).toContainEqual({ event: "mining_hashprice_internal_fault", code: "unexpected" });
    expect(lines.join("")).not.toMatch(/4242|boom/);
    warn.mockRestore();
  });
});

describe("MINING_HASHPRICE reads the height spellings callers send", () => {
  it.each(["840000", " 840000 ", "840,000", "840_000", "840000.0", "0xCD140"])("%j is block 840000", async (raw) => {
    resetHashpriceCacheForTests();
    block840000();
    const out = await handleMiningHashprice({ block_height: raw });
    expect(out.block_height).toBe(840000);
    expect(Number(out.hashprice_sats_per_ph_day)).toBeGreaterThan(0);
    expect(String(out.answer)).toContain("single-block reward");
  });

  it("the schema's own minimum, height 0, is read as a height and not refused", async () => {
    vi.stubGlobal("fetch", async (url: unknown) => new Response(String(url).includes("tip/height") ? tip : "not-a-hash", { status: 200 }));
    const out = await handleMiningHashprice({ block_height: "0" });
    expect(out.reason_code).toBe("HISTORICAL_UNAVAILABLE");
    expect(out.reason_code).not.toBe("UNREADABLE_HEIGHT");
  });

  it("an empty height means the current tip", async () => {
    current();
    const out = await handleMiningHashprice({ block_height: "  " });
    expect(out.block_height).toBe(977127);
  });

  it("parseBlockHeight pins the spellings it accepts", () => {
    expect(parseBlockHeight("840,000")).toBe(840000);
    expect(parseBlockHeight(" 840000 ")).toBe(840000);
    expect(parseBlockHeight("840000.0")).toBe(840000);
    expect(parseBlockHeight("0xCD140")).toBe(840000);
    expect(parseBlockHeight(840000)).toBe(840000);
    expect(parseBlockHeight("")).toBeNull();
    expect(parseBlockHeight(undefined)).toBeNull();
    for (const bad of ["84,00", "12,3456", "1,2345", "1,,000", "840000.5", "8 4 0", "0x", "1e9"]) expect(Number.isNaN(parseBlockHeight(bad) as number)).toBe(true);
  });
});

describe("MINING_HASHPRICE over the wire", () => {
  it("GET /v1/mining-hashprice answers 200 for a height it cannot read", async () => {
    const app = buildServer();
    try {
      const bad = await app.inject({ url: "/v1/mining-hashprice?block_height=" + encodeURIComponent("84,00") });
      expect(bad.statusCode).toBe(200);
      expect((bad.json() as { reason_code: string }).reason_code).toBe("UNREADABLE_HEIGHT");
      current();
      const ok = await app.inject({ url: "/v1/mining-hashprice?block_height=" + encodeURIComponent("840,000") });
      expect(ok.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
