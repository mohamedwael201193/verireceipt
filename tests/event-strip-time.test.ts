import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const scratch = mkdtempSync("/tmp/event-strip-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// The search bodies are the real ones, captured from the venue on 2026-12-26: the exact ask returns its
// own market (closed, UMA resolved, clean 0/1 pair) and the fragment "50AM ET" returns three unrelated
// markets, one of which is the December Bitcoin market that made the handler refuse. Stubbing them is what
// makes this a guard rather than a report on today's network: the wrong-market body is always available to
// the code under test, so a strip that truncates will always find it.
vi.mock("../src/handlers/eventSource", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const read = (n: string) => fs.readFileSync(path.join(__dirname, "fixtures/event", n), "utf8");
  return {
    eventBody: vi.fn(async (url: string) => {
      const seen = ((globalThis as { __eventUrls?: string[] }).__eventUrls ??= []);
      seen.push(url);
      if (url.includes("q=50AM")) return { raw: read("fragment-50am-et.json"), url };
      if (url.includes("March%201")) return { raw: read("ethereum-march1-window.json"), url };
      if (url.includes("Bitcoin%20Up%20or%20Down")) return { raw: read("bitcoin-family.json"), url };
      const g = globalThis as { __stripBody?: string; __rawBody?: string };
      if (url.includes("Will%20Apple")) return { raw: g.__stripBody ?? read("bitcoin-family.json"), url };
      if (url.includes("Does%20the%20condition")) return { raw: g.__rawBody ?? read("bitcoin-family.json"), url };
      throw new Error(`unexpected url ${url}`);
    }),
  };
});

import { stripWrapper } from "../src/handlers/eventRewrite";
import { handleEventOutcome, matchMarket, parseSearch } from "../src/handlers/eventOutcome";

afterEach(() => {
  vi.clearAllMocks();
  (globalThis as { __eventUrls?: string[] }).__eventUrls = [];
});

describe("the wrapper strip never truncates a timed market title", () => {
  it("does not strip at a colon that sits inside a clock time", () => {
    expect(stripWrapper("Ethereum Up or Down - March 1, 1:45AM-1:50AM ET")).toBeNull();
    expect(stripWrapper("Bitcoin Up or Down - December 25, 8:45AM-8:50AM ET")).toBeNull();
    // A colon between digits is punctuation inside the question even when it is not a clock. This case is
    // what proves the digit rule is not redundant with the scope rule: the ratio strip keeps every scope
    // token (1 and 2026 both survive), so only the digit rule can refuse it.
    expect(stripWrapper("Will the ratio be 1:1 in 2026?")).toBeNull();
  });

  it("still strips a genuine label in front of the question", () => {
    expect(stripWrapper("Does the condition hold: Will Apple close above $200 in 2026?")).toEqual({
      query: "Will Apple close above $200 in 2026",
      rule: "wrapper_clause",
    });
  });

  it("refuses a strip that would drop the ask's own scope", () => {
    expect(stripWrapper("Question 3: Will Apple close above $200 in 2026?")).toBeNull();
  });

  it("resolves the epoch-246 ask instead of searching its fragment", async () => {
    const r = await handleEventOutcome({ event: "Ethereum Up or Down - March 1, 1:45AM-1:50AM ET" });
    const urls = (globalThis as { __eventUrls?: string[] }).__eventUrls ?? [];
    expect(urls.some((u) => u.includes("q=50AM"))).toBe(false);
    expect(urls.some((u) => u.includes("March%201"))).toBe(true);
    expect(r.outcome).toBe("no");
    expect(r.resolved_yes).toBe(false);
    expect(String(r.answer)).toContain("March 1, 1:45AM-1:50AM ET");
  });
});

describe("a fragment is not a question", () => {
  it("never lets containment select on two tokens", () => {
    // The fragment the truncating strip produced. The venue really does return a February Bitcoin market for
    // it, so containment would select that market if two tokens were allowed to be a question.
    const body = JSON.parse(readFileSync(join(__dirname, "fixtures/event", "fragment-50am-et.json"), "utf8")) as unknown;
    const markets = parseSearch(JSON.stringify(body));
    expect(markets.length).toBeGreaterThan(0);
    expect(() => matchMarket(markets, "50AM ET")).toThrow(/EVENT_NOT_FOUND|no Polymarket market/);
  });

  it("answers a windowed ask with its own window, not a fragment match", async () => {
    const urls: string[] = [];
    (globalThis as { __eventUrls?: string[] }).__eventUrls = urls;
    const r = await handleEventOutcome({ event: "Bitcoin Up or Down - April 2, 9:50PM-9:55PM ET" });
    expect(r.event).toBe("Bitcoin Up or Down - April 2, 9:50PM-9:55PM ET");
    expect(urls.some((u) => /q=9%3A50|q=9:50|q=50PM/.test(u))).toBe(false);

    const r2 = await handleEventOutcome({ event: "Bitcoin Up or Down - March 19, 11:10PM-11:15PM ET" });
    expect(r2.event).toBe("Bitcoin Up or Down - March 19, 11:10PM-11:15PM ET");
  });
});

describe("a stripped match must carry the question's subject words", () => {
  it("rejects a slug match whose question is about something else", async () => {
    // The slug path can select a market whose TEXT does not contain the query at all: the query kebab-cases
    // to the venue's own slug. Without the subject check that market is verified for a question it does not
    // answer. Here the venue answers the stripped query with a February Bitcoin window that carries the
    // Apple query's slug, and the raw ask with an empty page: the handler must not serve the Bitcoin window.
    const feb = {
      question: "Bitcoin Up or Down - February 23, 5:50PM-5:55PM ET",
      slug: "will-apple-close-above-200-in-2026", closed: true, umaResolutionStatus: "resolved",
      outcomes: ["Up", "Down"], outcomePrices: ["1", "0"], endDate: "2026-02-23T23:00:00Z",
      closedTime: "2026-02-23 23:00:20+00", resolutionSource: "https://data.chain.link/streams/btc-usd",
    };
    const stripBody = JSON.stringify({ events: [{ id: "1", title: feb.question, series: [{ id: "10684", slug: "btc-up-or-down-5m" }], markets: [feb] }] });
    const rawBody = JSON.stringify({ events: [] });
    const g = globalThis as { __stripBody?: string; __rawBody?: string; __eventUrls?: string[] };
    g.__stripBody = stripBody;
    g.__rawBody = rawBody;
    g.__eventUrls = [];

    const r = await handleEventOutcome({ event: "Does the condition hold: Will Apple close above $200 in 2026?" });
    expect(r.event).not.toBe(feb.question);
    expect(String(r.answer ?? "")).not.toContain("February 23, 5:50PM-5:55PM ET");
    delete g.__stripBody;
    delete g.__rawBody;
  });
});
