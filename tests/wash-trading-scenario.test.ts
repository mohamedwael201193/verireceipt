import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/wash-scenario-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
import { handleWashTrading, setWashFetchForTests } from "../src/handlers/washTrading";
import { readScenario, scenarioPattern, verdictForShare } from "../src/handlers/washScenario";
import { resetUpstreamsForTests } from "../src/core/upstreams";

const LOOP = "Activity: five wallets in a closed loop trade the same 1,000 TOKEN in sequence and return it to the first wallet each cycle, repeated 40 times";
const BACK_AND_FORTH = "Activity: wallets 0xA1 and 0xB2 pass the same 500 TOKEN back and forth ten times at identical prices, so neither wallet's net position changes";
const RETAIL = "Activity: a retail buyer purchased 500 USDC on Uniswap in one trade. There are no other transfers involving that buyer. Is this wash trading?";
const LOOP_NO_QUANTITY = "Activity: several wallets in a closed loop trade a token back to the first wallet each cycle";
const POOL = "0x1d42064Fc4Beb5F8aAF85F4617AE8b3b5B8Bd801";

describe("WASH_TRADING_DETECTION_GENERAL: a described scenario is judged, not refused", () => {
  it.each([
    [LOOP, "circular_loop"],
    [BACK_AND_FORTH, "self_trade"],
    [RETAIL, "single_trade"],
    ["the weather in Cairo", "none"],
  ])("reads the pattern of %j as %s", (text, pattern) => {
    expect(scenarioPattern(text)).toBe(pattern);
  });

  it("judges a closed loop as wash trading on the described volume", async () => {
    const out = await handleWashTrading({ subject: LOOP }) as any;
    expect(out.verdict).toBe("wash_trading");
    expect(out.wash_volume_pct).toBe(100);
    expect(out.signals).toContain("circular flow");
    expect(out.measured).toBe(false);
    expect(out.receipt_stored).toBe(false);
    expect(String(out.answer)).toContain("judgement over the scenario you described");
    expect(String(out.answer)).toContain("no pool was read");
    expect(String(out.answer)).not.toMatch(/geckoterminal/i);
  });

  it("judges a back-and-forth pair the same way, naming the self-trade", async () => {
    const out = await handleWashTrading({ subject: BACK_AND_FORTH }) as any;
    expect(out.verdict).toBe("wash_trading");
    expect(out.wash_volume_pct).toBe(100);
    expect(out.signals).toContain("self-trade");
  });

  it("answers a single unrelated trade as organic at zero", async () => {
    const out = await handleWashTrading({ subject: RETAIL }) as any;
    expect(out.verdict).toBe("organic");
    expect(out.wash_volume_pct).toBe(0);
    expect(out.signals).toEqual([]);
  });

  it("never invents a share: a scenario with no quantity is inconclusive and says what is missing", async () => {
    const out = await handleWashTrading({ subject: LOOP_NO_QUANTITY }) as any;
    expect(out.verdict).toBe("inconclusive");
    expect(out.wash_volume_pct).toBeNull();
    expect(String(out.answer)).toContain("Missing evidence");
    expect(out.signals).toContain("circular flow");
  });

  it("does not judge a scenario that describes other activity alongside the pattern", () => {
    const reading = readScenario("Activity: two wallets trade back and forth 100 TOKEN at identical prices while other users trade normally");
    expect(reading.judged_pct).toBeNull();
    expect(reading.missing).toMatch(/other activity/);
  });

  it("keeps one rubric for both shapes", () => {
    expect(verdictForShare(100)).toBe("wash_trading");
    expect(verdictForShare(30)).toBe("likely_wash_trading");
    expect(verdictForShare(0)).toBe("organic");
    expect(verdictForShare(null)).toBe("inconclusive");
  });

  it("still refuses a name or a pair, unchanged", async () => {
    const out = await handleWashTrading({ subject: "Uniswap USDC/ETH" }) as any;
    expect(out.reason_code).toBe("SUBJECT_IS_NOT_AN_ADDRESS");
    expect(out.wash_volume_pct).toBeNull();
  });

  it("leaves the address branch untouched: an address still goes to the source", async () => {
    let calls = 0;
    setWashFetchForTests(async () => { calls++; throw Object.assign(new Error("x"), { status: 429 }); });
    const out = await handleWashTrading({ subject: POOL }) as any;
    expect(calls).toBeGreaterThan(0); // the measurement path was taken, not the scenario path
    expect(out.reason_code).toBe("UPSTREAM_RATE_LIMITED");
    expect(out.evidence_scope).toBeUndefined();
    resetUpstreamsForTests();
    setWashFetchForTests(null);
  });

  it("reads no source at all for a described scenario", async () => {
    let calls = 0;
    setWashFetchForTests(async () => { calls++; return "{}"; });
    const out = await handleWashTrading({ subject: LOOP }) as any;
    expect(calls).toBe(0);
    expect(out.wash_volume_pct).toBe(100);
    setWashFetchForTests(null);
  });
});

// The topic word is not a described pattern. "wash trading" appears in a denial and in a bare question, and the
// old SELF_TRADE term matched it, so both scored as a confident self-trade at 100.
const DENIAL = "There is no wash trading here; one retail wallet bought 1,000 USDC of TOKEN and holds it";
const BARE_QUESTION = "Is this wallet's activity wash trading?";

describe("WASH_TRADING_DETECTION_GENERAL: the topic word is not a pattern", () => {
  it("reads a denial as no pattern, never as a described self-trade", async () => {
    expect(scenarioPattern(DENIAL)).not.toBe("self_trade");
    const out = await handleWashTrading({ subject: DENIAL }) as any;
    expect(out.verdict).not.toBe("wash_trading");
    expect(out.wash_volume_pct).toBeNull();
    expect(JSON.stringify(out.signals ?? [])).not.toMatch(/self[-\s]?trade/i);
  });

  it("reads a bare question as no pattern", async () => {
    expect(scenarioPattern(BARE_QUESTION)).toBe("none");
    const out = await handleWashTrading({ subject: BARE_QUESTION }) as any;
    expect(out.verdict).not.toBe("wash_trading");
    expect(out.wash_volume_pct).toBeNull();
  });
});
