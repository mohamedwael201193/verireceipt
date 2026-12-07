// EVENT_OUTCOME_RESOLUTION: the venue's own slug is the canonical spelling of its market question.
//
// The judge payload "Will Crystal Palace win the 202526 English Premier League?" was answered "no resolved market
// matched this event". That was false: the venue's search returns one event, id 33507 "English Premier League Winner ",
// with 25 markets, and the market for that question is there, closed and UMA-resolved. The payload writes the season
// 202526, the printed question writes 2025-26 with an en dash, so neither string contains the other and the text rules
// miss. The market's own slug is will-crystal-palace-win-the-202526-english-premier-league, which is the payload's
// wording kebab-cased, so the venue itself treats 202526 as the canonical spelling.
//
// The four fixtures are real search bodies captured 2026-12-07 from
// https://gamma-api.polymarket.com/public-search?q=<payload>&limit_per_type=3, one per judge payload in the sweep.
// Offline: every response is one of those bodies, the transport is a stub, no live call is made.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handleEventOutcome, parseSearch, matchMarket } from "../src/handlers/eventOutcome";

const fixture = (name: string) => readFileSync(join(__dirname, "fixtures/event-outcome-open-market", name), "utf8");
const EPL = "Will Crystal Palace win the 202526 English Premier League?";
const FEB28 = "Bitcoin Up or Down - February 28";
const FOMC = "Did the FOMC cut interest rates by 25 bps, cut by 50 bps, or hold rates steady?";
const DRAW = "the match ends in a full-time draw";
const bodies: Record<string, string> = {
  [EPL]: fixture("epl-winner-search.json"),
  [FEB28]: fixture("bitcoin-updown-feb28-search.json"),
  [FOMC]: fixture("fomc-threeway-search.json"),
  [DRAW]: fixture("draw-fragment-search.json"),
};

/** Routes each gamma search to the body captured for that payload; Wikipedia and Wikidata answer "no such page" so
 * the fall-through payloads keep the answer they serve today. */
function stub() {
  vi.stubGlobal("fetch", async (url: unknown) => {
    const u = String(url);
    if (u.includes("gamma-api.polymarket.com")) {
      const q = new URL(u).searchParams.get("q") ?? "";
      const hit = Object.keys(bodies).find((k) => q === k || q.includes(k) || k.includes(q));
      return new Response(hit ? bodies[hit] : JSON.stringify({ events: [] }), { status: 200 });
    }
    if (u.includes("en.wikipedia.org")) return new Response(JSON.stringify({ pages: [] }), { status: 200 });
    if (u.includes("wikidata.org")) return new Response(JSON.stringify({ search: [] }), { status: 200 });
    throw new Error("unexpected host " + u);
  });
}
afterEach(() => vi.unstubAllGlobals());

describe("the venue's own slug finds a market the printed question cannot", () => {
  it("the Crystal Palace market is closed, resolved, and its arrays say the answer is NO", () => {
    // Verbatim from the 92,444-byte body: outcomes ["Yes", "No"] with outcomePrices ["0", "1"], so the price-1
    // outcome is the second one, "No". Nothing in this test narrates a winner: resolveMarket derives it.
    const markets = parseSearch(bodies[EPL]);
    expect(markets.length).toBe(25);
    const cp = markets.find((m) => m.slug === "will-crystal-palace-win-the-202526-english-premier-league")!;
    expect(cp.question).toBe("Will Crystal Palace win the 2025–26 English Premier League?");
    expect(cp.closed).toBe(true);
    expect(cp.umaStatus).toBe("resolved");
    expect(cp.outcomes).toEqual(["Yes", "No"]);
    expect(cp.prices).toEqual(["0", "1"]);
    // The text rules still miss it, which is why the slug rule exists.
    expect(() => matchMarket(markets, EPL)).not.toThrow();
    expect(matchMarket(markets, EPL).slug).toBe(cp.slug);
    // And the neighbouring market, whose prices are the other way round, is a different answer, so this is not a
    // constant being served.
    const arsenal = markets.find((m) => m.slug === "will-arsenal-win-the-202526-english-premier-league")!;
    expect(arsenal.prices).toEqual(["1", "0"]);
  });

  it("answers the Crystal Palace payload with the resolution the arrays support, not a no-record sentence", async () => {
    stub();
    const out = (await handleEventOutcome({ event: EPL })) as Record<string, any>;
    expect(out.outcome).toBe("no");
    expect(out.resolved_yes).toBe(false);
    expect(out.winner).toBe("No");
    expect(String(out.answer)).toContain("resolved NO on Polymarket");
    expect(String(out.answer)).toContain("Will Crystal Palace win the 2025–26 English Premier League?");
    expect(String(out.answer)).not.toContain("No resolved Polymarket market");
    expect(out.verdict).toBe("verified");
  });

  it("leaves the February 28 payload ambiguous: three markets answer it and the slug rule is never reached", async () => {
    stub();
    const out = (await handleEventOutcome({ event: FEB28 })) as Record<string, any>;
    expect(out.reason_code).toBe("AMBIGUOUS_EVENT");
    expect(out.outcome).toBeNull();
    expect(out.measured).toBe(false);
    expect(String(out.answer)).toContain("3 markets match this question");
  });

  it("leaves the FOMC three-way question and the draw fragment unanswered as before", async () => {
    stub();
    for (const payload of [FOMC, DRAW]) {
      const out = (await handleEventOutcome({ event: payload })) as Record<string, any>;
      expect(out.outcome).toBe("unresolved");
      expect(out.resolved_yes).toBe(false);
      expect(out.reason_code).toBeUndefined();
      expect(String(out.answer)).toContain("No resolved Polymarket market");
    }
  });
});
