import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const scratch = mkdtempSync("/tmp/event-family-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const fixture = (n: string) => readFileSync(join(__dirname, "fixtures/event", n), "utf8");

type Body = { events: { id?: string; title?: string; series?: Record<string, unknown>[]; markets: Record<string, unknown>[] }[] };
const body = (n: string) => JSON.parse(fixture(n)) as Body;
const setBody = (b: Body) => { (globalThis as { __familyBody?: string }).__familyBody = JSON.stringify(b); };
const market = (b: Body, question: string) => {
  const m = b.events.flatMap((e) => e.markets).find((x) => x.question === question);
  if (!m) throw new Error(`fixture lost its market: ${question}`);
  return m;
};

vi.mock("../src/handlers/eventSource", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const read = (n: string) => fs.readFileSync(path.join(__dirname, "fixtures/event", n), "utf8");
  return {
    eventBody: vi.fn(async (url: string) => {
      const g = globalThis as { __eventUrls?: string[]; __familyBody?: string };
      (g.__eventUrls ??= []).push(url);
      if (url.includes("Bitcoin%20Up%20or%20Down")) return { raw: g.__familyBody ?? read("bitcoin-family.json"), url };
      if (url.includes("March%201")) return { raw: (globalThis as { __windowBody?: string }).__windowBody ?? read("ethereum-march1-window.json"), url };
      throw new Error(`unexpected url ${url}`);
    }),
  };
});
vi.mock("../src/handlers/eventWikipedia", async () => {
  const { ApiError } = await import("../src/core/errors");
  return { wikipediaEventOutcome: vi.fn(async () => { throw new ApiError(404, "EVENT_NOT_FOUND", "stub: no Wikipedia page for this event"); }) };
});
vi.mock("../src/handlers/eventWikidata", () => ({ wikidataEventOutcome: vi.fn(async () => null) }));

import { handleEventOutcome } from "../src/handlers/eventOutcome";

afterEach(() => {
  vi.clearAllMocks();
  const g = globalThis as { __eventUrls?: string[]; __familyBody?: string; __windowBody?: string };
  g.__eventUrls = [];
  delete g.__familyBody;
  delete g.__windowBody;
});

describe("a family name asserts the most recent assertable window of one series", () => {
  it("asserts the most recent resolved market and names the series and the window in the answer", async () => {
    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.event).toBe("Bitcoin Up or Down - April 2, 9:50PM-9:55PM ET");
    expect(r.outcome).toBe("no");
    expect(r.resolved_yes).toBe(false);
    const answer = String(r.answer);
    expect(answer).toContain("April 2, 9:50PM-9:55PM ET");
    expect(answer).toContain("in series btc-up-or-down-5m");
    expect(answer).toContain("3 of the markets this search returned");
    expect(answer).toContain("most recent of them by its own end date");
    // The sentence bounds its own claim: one search page is not the catalogue, and it must say so.
    expect(answer).toContain("not the whole catalogue");
    expect(answer).not.toContain("the most recent RESOLVED one was selected");
  });

  it("never asserts an unresolved market, even when it is the most recent", async () => {
    const b = body("bitcoin-family.json");
    const newest = market(b, "Bitcoin Up or Down - April 2, 9:50PM-9:55PM ET");
    delete newest.umaResolutionStatus;
    newest.endDate = "2027-01-01T00:00:00Z";
    // Assert the input's own shape before asserting the behaviour.
    expect(newest.umaResolutionStatus).toBeUndefined();
    const others = b.events.flatMap((e) => e.markets).filter((m) => m !== newest);
    expect(Date.parse(String(newest.endDate))).toBeGreaterThan(Math.max(...others.map((m) => Date.parse(String(m.endDate)))));
    setBody(b);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.event).toBe("Bitcoin Up or Down - March 19, 11:10PM-11:15PM ET");
    expect(r.event).not.toBe(newest.question);
  });

  it("a family with no resolved market still refuses with the same null body", async () => {
    const b = body("bitcoin-family.json");
    const markets = b.events.flatMap((e) => e.markets);
    for (const m of markets) delete m.umaResolutionStatus;
    expect(markets.length).toBeGreaterThan(1);
    expect(markets.every((m) => m.umaResolutionStatus === undefined)).toBe(true);
    setBody(b);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.outcome).toBeNull();
    expect(r.resolved_yes).toBeNull();
    expect(r.measured).toBe(false);
    expect(r.receipt_stored).toBe(false);
  });

  it("an exact-window ask is asserted exactly as before, with no family note", async () => {
    const r = await handleEventOutcome({ event: "Ethereum Up or Down - March 1, 1:45AM-1:50AM ET" });
    expect(r.event).toBe("Ethereum Up or Down - March 1, 1:45AM-1:50AM ET");
    expect(r.outcome).toBe("no");
    expect(String(r.answer)).not.toContain("family");
  });
});

describe("membership is series identity, not a shared word prefix", () => {
  it("a newer window-titled market in a different series refuses instead of being ranked across series", async () => {
    // BOTH PAGES ARE REAL CAPTURES: the bare stem returns btc-up-or-down-5m and btc-up-or-down-15m side by
    // side, and they are different families. The 15m window is moved to the newest position so that a
    // rank-across-series bug would select it; the input is asserted before the behaviour is.
    const b = body("bitcoin-family.json");
    const other = body("bitcoin-15m-series.json");
    const fifteen = other.events[0];
    expect(fifteen.series?.[0]?.slug).toBe("btc-up-or-down-15m");
    expect(b.events[0].series?.[0]?.slug).toBe("btc-up-or-down-5m");
    const moved = fifteen.markets[0];
    moved.endDate = "2027-01-01T00:00:00Z";
    expect(moved.closed).toBe(true);
    expect(moved.umaResolutionStatus).toBe("resolved");
    expect(String(moved.question)).toContain("Bitcoin Up or Down - ");
    b.events.push(fifteen);
    expect(b.events.length).toBe(4);
    setBody(b);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.outcome).toBeNull();
    expect(r.resolved_yes).toBeNull();
    expect(r.event).toBeNull();
    expect(r.measured).toBe(false);
    expect(r.receipt_stored).toBe(false);
  });

  it("a newer same-stem question with different words in another series does not contaminate selection", async () => {
    // "Bitcoin Up or Down for the Year" shares the stem and is newer and resolved cleanly. It is not a window
    // of this family: the words after the stem are not date or time material.
    const b = body("bitcoin-family.json");
    b.events.push({
      id: "999001",
      title: "Bitcoin Up or Down for the Year",
      series: [{ id: "9001", slug: "btc-up-or-down-yearly", ticker: "btc-up-or-down-yearly" }],
      markets: [{
        question: "Bitcoin Up or Down for the Year", slug: "btc-up-or-down-for-the-year", closed: true,
        umaResolutionStatus: "resolved", outcomes: ["Up", "Down"], outcomePrices: ["1", "0"],
        endDate: "2027-01-01T00:00:00Z", closedTime: "2027-01-01T00:05:00Z",
        resolutionSource: "https://data.chain.link/streams/btc-usd",
      }],
    });
    expect(b.events.length).toBe(4);
    setBody(b);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.event).toBe("Bitcoin Up or Down - April 2, 9:50PM-9:55PM ET");
    expect(String(r.answer)).toContain("in series btc-up-or-down-5m");
    expect(String(r.answer)).not.toContain("for the Year");
  });

  it("a family whose markets carry no series identity is refused rather than guessed", async () => {
    const b = body("bitcoin-family.json");
    for (const e of b.events) delete e.series;
    expect(b.events.every((e) => e.series === undefined)).toBe(true);
    expect(b.events.flatMap((e) => e.markets).length).toBe(3);
    setBody(b);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.outcome).toBeNull();
    expect(r.resolved_yes).toBeNull();
    expect(r.measured).toBe(false);
  });

  it("a newer unassertable resolved market does not turn a family with a good answer into a failure", async () => {
    // Closed, UMA-resolved, and carrying a 0.6/0.4 pair: resolveMarket rejects it, so it is not a candidate
    // and the older clean window is asserted instead of the whole family failing.
    const b = body("bitcoin-family.json");
    const newest = market(b, "Bitcoin Up or Down - April 2, 9:50PM-9:55PM ET");
    newest.outcomePrices = ["0.6", "0.4"];
    expect(newest.closed).toBe(true);
    expect(newest.umaResolutionStatus).toBe("resolved");
    expect(newest.outcomePrices).toEqual(["0.6", "0.4"]);
    setBody(b);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.event).toBe("Bitcoin Up or Down - March 19, 11:10PM-11:15PM ET");
    expect(r.outcome).not.toBeNull();
    expect(r.resolved_yes).not.toBeNull();
    expect(String(r.answer)).toContain("March 19, 11:10PM-11:15PM ET");
  });
});

describe("a window has a shape, and order has a key", () => {
  it("a same-series newer token-only collision is not a window and does not get asserted", async () => {
    // "9999" passes a bag-of-allowed-tokens test (it is a number) and is not a dated window. Same series, closed,
    // UMA-resolved, clean pair, newer than everything real.
    const b = body("bitcoin-family.json");
    b.events.push({
      id: "999002",
      title: "Bitcoin Up or Down - 9999",
      series: [{ id: "10684", slug: "btc-up-or-down-5m", ticker: "btc-up-or-down-5m" }],
      markets: [{
        question: "Bitcoin Up or Down - 9999", slug: "btc-up-or-down-9999", closed: true,
        umaResolutionStatus: "resolved", outcomes: ["Up", "Down"], outcomePrices: ["1", "0"],
        endDate: "2027-01-01T00:00:00Z", closedTime: "2027-01-01T00:05:00Z",
        resolutionSource: "https://data.chain.link/streams/btc-usd",
      }],
    });
    expect(b.events.length).toBe(4);
    setBody(b);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.event).toBe("Bitcoin Up or Down - April 2, 9:50PM-9:55PM ET");
    expect(String(r.answer)).not.toContain("9999");
  });

  it("all-undated candidates refuse rather than calling the first row most recent", async () => {
    const b = body("bitcoin-family.json");
    const markets = b.events.flatMap((e) => e.markets);
    for (const m of markets) { delete m.endDate; delete m.closedTime; }
    expect(markets.length).toBe(3);
    expect(markets.every((m) => m.endDate === undefined && m.closedTime === undefined)).toBe(true);
    setBody(b);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.outcome).toBeNull();
    expect(r.resolved_yes).toBeNull();
    expect(r.measured).toBe(false);
  });

  it("a mixed dated/undated set refuses rather than letting response order decide", async () => {
    // One assertable market carries no order timestamp and comes FIRST in response order, the other is dated.
    // Comparing a number with null yields NaN, so a sort keeps response order and the undated row would be
    // called most recent. The undated candidate must stop the selection instead.
    const b = body("bitcoin-family.json");
    const first = b.events[0].markets[0];
    delete first.endDate;
    delete first.closedTime;
    const other = market(b, "Bitcoin Up or Down - March 19, 11:10PM-11:15PM ET");
    expect(first.endDate).toBeUndefined();
    expect(typeof other.endDate).toBe("string");
    expect(b.events[0].markets[0]).toBe(first);
    setBody(b);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.outcome).toBeNull();
    expect(r.resolved_yes).toBeNull();
    expect(r.measured).toBe(false);
  });

  it("two distinct assertable rows tied at the top refuse rather than taking response order", async () => {
    const b = body("bitcoin-family.json");
    const top = market(b, "Bitcoin Up or Down - April 2, 9:50PM-9:55PM ET");
    const second = market(b, "Bitcoin Up or Down - March 19, 11:10PM-11:15PM ET");
    second.endDate = top.endDate;
    expect(second.endDate).toBe(top.endDate);
    expect(second.question).not.toBe(top.question);
    setBody(b);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.outcome).toBeNull();
    expect(r.resolved_yes).toBeNull();
    expect(r.measured).toBe(false);
  });
});

describe("the sentence names the key it used, and never prints an empty date", () => {
  it("a candidate with no end date refuses instead of ordering by close time", async () => {
    // Close time is not an order key: the answer would have to name a key the reader cannot see in the title.
    // A candidate with no readable end date therefore leaves the family unordered and the handler refuses.
    const b = body("bitcoin-family.json");
    const winner = market(b, "Bitcoin Up or Down - April 2, 9:50PM-9:55PM ET");
    delete winner.endDate;
    winner.closedTime = "2026-04-03 01:55:23+00";
    expect(winner.endDate).toBeUndefined();
    setBody(b);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.outcome).toBeNull();
    expect(r.resolved_yes).toBeNull();
    expect(r.measured).toBe(false);
  });

  it("a same-series market carrying an impossible date is not a window", async () => {
    // Shape-valid, moment-invalid: April has 30 days and no 99th hour. It must not displace the real window.
    const b = body("bitcoin-family.json");
    b.events.push({
      id: "999003",
      title: "Bitcoin Up or Down - April 99, 99:99PM ET",
      series: [{ id: "10684", slug: "btc-up-or-down-5m", ticker: "btc-up-or-down-5m" }],
      markets: [{
        question: "Bitcoin Up or Down - April 99, 99:99PM ET", slug: "btc-up-or-down-april-99", closed: true,
        umaResolutionStatus: "resolved", outcomes: ["Up", "Down"], outcomePrices: ["1", "0"],
        endDate: "2027-01-01T00:00:00Z", closedTime: "2027-01-01T00:05:00Z",
        resolutionSource: "https://data.chain.link/streams/btc-usd",
      }],
    });
    expect(b.events.length).toBe(4);
    setBody(b);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.event).toBe("Bitcoin Up or Down - April 2, 9:50PM-9:55PM ET");
    expect(String(r.answer)).not.toContain("April 99");
  });

  it("a single-market answer with no end date shows the close time and no empty field", async () => {
    const b = body("ethereum-march1-window.json");
    const m = b.events[0].markets[0];
    delete m.endDate;
    m.closedTime = "2026-03-01 06:50:25+00";
    expect(m.endDate).toBeUndefined();
    (globalThis as { __windowBody?: string }).__windowBody = JSON.stringify(b);

    const r = await handleEventOutcome({ event: "Ethereum Up or Down - March 1, 1:45AM-1:50AM ET" });
    const answer = String(r.answer);
    expect(r.event).toBe("Ethereum Up or Down - March 1, 1:45AM-1:50AM ET");
    expect(answer).toContain("closed 2026-03-01 06:50:25+00");
    expect(answer).not.toMatch(/end date\s*[),;.]/);
  });
});
