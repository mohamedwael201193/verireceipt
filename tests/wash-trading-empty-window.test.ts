// WASH_TRADING: a window that was read and held nothing measurable is a limitation with its own sentence,
// not a refusal and not a zero share. The three causes below are three different facts about the source, so
// one string covering all of them would be false for at least two - which is why each has its own branch.
// The priced-window answer is pinned against the string the build at cum/t18 itself served.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
mkdirSync(resolve(process.cwd(), "..", "tmp"), { recursive: true });
const SCRATCH = mkdtempSync(join(resolve(process.cwd(), "..", "tmp"), "wash-empty-"));
process.env.SQLITE_PATH = join(SCRATCH, "r.sqlite");
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));
afterEach(() => { vi.restoreAllMocks(); setWashFetchForTests(null); });

import { handleWashTrading, setWashFetchForTests } from "../src/handlers/washTrading";

const fx = (n: string) => readFileSync(join(__dirname, "fixtures", "wash", n), "utf8");
const S_POOL = fx("s_pool.json"), T_PRICED = fx("base_0xdebaebe5b2729f7d62072b2ea40472d78d2c1626.json");
const POOL = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";

function route(trades: string) {
  setWashFetchForTests(async (url: string) => {
    if (url.includes("/search/pools")) return S_POOL;
    if (url.endsWith("/trades")) return trades;
    throw new Error("unexpected " + url);
  });
}
// SYNTHETIC rows: only the shape matters here, not any real trade.
const row = (i: number, volume: unknown) => ({ attributes: { kind: i % 2 === 0 ? "buy" : "sell", tx_from_address: "0x" + (i + 1).toString(16).padStart(40, "0"), volume_in_usd: volume, block_number: 1000 + i, tx_hash: "0x" + i.toString(16).padStart(64, "0"), block_timestamp: "2026-11-26T10:00:00Z" } });
const synth = (rows: unknown[]) => JSON.stringify({ data: rows });

async function limitation(trades: string) {
  route(trades);
  const out: any = await handleWashTrading({ subject: POOL });
  expect(out.measured).toBe(false);
  expect(out.reason_code).toBe("NO_RECENT_TRADES");
  expect(out.wash_volume_pct).toBeNull();
  expect(out.receipt_stored).toBe(false);
  expect(out.verdict).toBe("inconclusive");
  expect(out.signals).toEqual([]);
  expect(String(out.answer)).toContain("wash_volume_pct is null (not zero)");
  expect(String(out.answer)).toMatch(/^No wash-trading share was measured for /);
  // It is a limitation, never a clean finding and never a share of zero.
  expect(String(out.answer)).not.toMatch(/no wash[- ]trading (was )?detected/i);
  expect(String(out.answer)).not.toContain("0%");
  return out;
}

/** An empty window is a measurement now: zero volume traded means a zero share, and the sentence says so. */
async function measuredEmpty(trades: string) {
  route(trades);
  const out: any = await handleWashTrading({ subject: POOL });
  expect(out.measured).toBe(true);
  expect(out.reason_code).toBe("NO_RECENT_TRADES");
  expect(out.wash_volume_pct).toBe(0);
  expect(out.receipt_stored).toBe(false);
  expect(out.verdict).toBe("organic");
  expect(out.signals).toEqual([]);
  expect(String(out.answer)).toMatch(/^No wash trading in the pool /);
  expect(String(out.answer)).toContain("wash-trading share is zero");
  expect(String(out.answer)).toContain("0 trades, 0 USD volume");
  return out;
}

describe("a window with nothing measurable in it", () => {
  it("an empty window states the measured zero and never names a cause that did not happen", async () => {
    const out = await measuredEmpty(synth([]));
    expect(String(out.answer)).toContain("returned no trades in its latest window");
    expect(out.rows_returned).toBe(0);
    expect(out.sampled_rows).toBe(0);
    expect(out.priced_rows).toBe(0);
    expect(out.span_oldest).toBeNull();
    expect(out.span_newest).toBeNull();
    // The old single string would have claimed a budget overrun for a source that answered normally.
    expect(String(out.answer)).not.toContain("time budget");
    expect(String(out.answer)).not.toContain("rate limited");
    expect(String(out.answer)).not.toContain("did not answer");
  });

  it("a window whose trades carried no USD price says the window was read and every trade excluded", async () => {
    const out = await limitation(synth([row(1, null), row(2, ""), row(3, "  ")]));
    expect(String(out.answer)).toContain("returned 3 trades for this pool's latest window; the 3 most recent were read and none of them carried a USD volume");
    expect(out.rows_returned).toBe(3);
    expect(out.sampled_rows).toBe(3);
    expect(out.priced_rows).toBe(0);
    expect(out.unpriced_rows).toBe(3);
    // The span comes from the sampled rows, not from the priced-only stats, so it is never "..".
    expect(out.span_oldest).toBe("2026-11-26T10:00:00Z");
    expect(out.span_newest).toBe("2026-11-26T10:00:00Z");
    expect(String(out.answer)).not.toContain("..");
    expect(String(out.answer)).not.toContain("time budget");
  });

  it("a window of zero-volume trades is a third case, not the unpriced one", async () => {
    const out = await limitation(synth([row(1, "0"), row(2, "0")]));
    expect(String(out.answer)).toContain("returned 2 trades for this pool's latest window; of the 2 most recent read, 2 carried a price of zero and 0 carried none");
    // The sentence names the split rather than generalising over rows it did not read.
    expect(String(out.answer)).not.toContain("every one of them");
    expect(out.priced_rows).toBe(2);
    expect(out.unpriced_rows).toBe(0);
    expect(out.span_oldest).toBe("2026-11-26T10:00:00Z");
    expect(String(out.answer)).not.toContain("none of them carried a USD volume");
  });

  it("a 400-row page names both numbers: what the source returned and what was read", async () => {
    // The source returns 400 rows; the reader takes the 300 most recent, all unpriced. A sentence built on
    // rows_returned would claim something about 100 rows it never looked at, and a sentence built on window.length
    // would understate what the source returned - this test is red for either mistake.
    const rows = [...Array.from({ length: 300 }, (_x, i) => row(i, null)), ...Array.from({ length: 100 }, (_x, i) => row(400 + i, "1500"))];
    const out = await limitation(synth(rows));
    expect(out.rows_returned).toBe(400);
    expect(out.sampled_rows).toBe(300);
    expect(out.priced_rows).toBe(0);
    expect(out.unpriced_rows).toBe(300);
    expect(String(out.answer)).toContain("returned 400 trades for this pool's latest window; the 300 most recent were read and none of them carried a USD volume");
    expect(String(out.answer)).not.toContain("returned 300 trades");
  });

  it("a 400-row page of zero-priced rows states the split of the rows actually read", async () => {
    const rows = [...Array.from({ length: 300 }, (_x, i) => row(i, "0")), ...Array.from({ length: 100 }, (_x, i) => row(400 + i, "1500"))];
    const out = await limitation(synth(rows));
    expect(out.rows_returned).toBe(400);
    expect(out.sampled_rows).toBe(300);
    expect(out.priced_rows).toBe(300);
    expect(out.zero_priced_rows).toBe(300);
    expect(String(out.answer)).toContain("returned 400 trades for this pool's latest window; of the 300 most recent read, 300 carried a price of zero and 0 carried none");
  });

  it("a window that mixes a zero price with no price states both counts, never 'every one of them'", async () => {
    const out = await limitation(synth([row(1, null), row(2, "0")]));
    expect(out.priced_rows).toBe(1);
    expect(out.unpriced_rows).toBe(1);
    expect(out.zero_priced_rows).toBe(1);
    expect(String(out.answer)).toContain("of the 2 most recent read, 1 carried a price of zero and 1 carried none");
    expect(String(out.answer)).not.toContain("every one of them");
    expect(String(out.answer)).not.toContain("none of them carried a USD volume");
  });

  it("the three causes produce three different sentences, so a constant cannot stand in for them", async () => {
    const empty = String((await measuredEmpty(synth([]))).answer);
    const unpriced = String((await limitation(synth([row(1, null)]))).answer);
    const zero = String((await limitation(synth([row(1, "0")]))).answer);
    expect(new Set([empty, unpriced, zero]).size).toBe(3);
  });

  it("a second call is a read of its own: a limitation is never cached and re-served as a measurement", async () => {
    const seen: string[] = [];
    setWashFetchForTests(async (url: string) => { seen.push(url); if (url.includes("/search/pools")) return S_POOL; if (url.endsWith("/trades")) return synth([]); throw new Error("unexpected " + url); });
    const first: any = await handleWashTrading({ subject: POOL });
    const second: any = await handleWashTrading({ subject: POOL });
    expect(seen.filter((u) => u.endsWith("/trades"))).toHaveLength(2);
    for (const out of [first, second]) {
      expect(out.measured).toBe(true);
      expect(out.reason_code).toBe("NO_RECENT_TRADES");
      expect(out.wash_volume_pct).toBe(0);
      expect(String(out.answer)).toContain("returned no trades in its latest window");
    }
    expect(String(second.answer)).toBe(String(first.answer));
  });

  it("a priced window still answers with its share, byte for byte what the build at cum/t18 served", async () => {
    route(T_PRICED);
    const out: any = await handleWashTrading({ subject: POOL });
    const base = readFileSync(join(__dirname, "fixtures", "wash", "priced-window-answer-at-cum-t18.txt"), "utf8");
    expect(String(out.answer)).toBe(base);
    expect(out.wash_volume_pct).toBe(0.820959);
    expect(out.verdict).toBe("organic");
    expect(out.reason_code).toBeUndefined();
    expect(out.measured).toBeUndefined();
  });
});
