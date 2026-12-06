// The graded shape of epoch 129: "Does the condition hold: FC Augsburg wins this match outright at
// full time?" Both bodies below are the real gamma responses, retrieved 2026-12-06: the wrapper shape
// returns two film-gross questions and a card question, and the bare question returns the Augsburg vs.
// Koln fixtures. The wrapper is a label, not part of what the market asks, so the question is searched
// first and the sentence as asked stays the fallback.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/event-outcome-fixture-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleEventOutcome, parseSearch } from "../src/handlers/eventOutcome";
import { stripWrapper } from "../src/handlers/eventRewrite";
import { eventTitleMatch, fixtureNote } from "../src/handlers/eventTitleMatch";

const WRAPPER_Q = "Does the condition hold: FC Augsburg wins this match outright at full time?";
const BARE_Q = "FC Augsburg wins this match outright at full time";
const wrapperBody = readFileSync(join(__dirname, "fixtures/event-outcome/augsburg-wrapper-search.json"), "utf8");
const questionBody = readFileSync(join(__dirname, "fixtures/event-outcome/augsburg-question-search.json"), "utf8");

/** Serve the two recorded searches by the query they carry, and fail loudly on anything else. */
function stubSearches(): string[] {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: any) => {
    const url = String(typeof input === "string" ? input : input.url);
    calls.push(url);
    const q = new URL(url).searchParams.get("q") ?? "";
    if (q === BARE_Q) return new Response(questionBody, { status: 200 });
    if (q === WRAPPER_Q) return new Response(wrapperBody, { status: 200 });
    throw new Error(`unexpected upstream call in this test: ${url}`);
  });
  return calls;
}

describe("a label in front of the question is stripped for the search", () => {
  it("strips the wrapper clause and the trailing question mark", () => {
    expect(stripWrapper(WRAPPER_Q)).toEqual({ query: BARE_Q, rule: "wrapper_clause" });
  });
  it("leaves a question with no label alone", () => {
    expect(stripWrapper("Will Harry Kane finish in the top 3 of the 2026 Ballon d'Or?")).toBeNull();
  });
  it("does not strip a colon whose tail is not a question", () => {
    expect(stripWrapper("Score: 2-1")).toBeNull();
  });
});

describe("a question that names the fixture and the winner, and no date", () => {
  const markets = parseSearch(questionBody);

  it("the recorded body is what this file claims", () => {
    expect(markets.length).toBe(9);
    expect(markets.filter((m) => m.event === "FC Augsburg vs. 1. FC Köln").length).toBe(6);
    expect(markets.filter((m) => m.closed && m.umaStatus === "resolved").length).toBe(6);
  });
  it("selects the most recent closed fixture and names it", () => {
    const match = eventTitleMatch(markets, BARE_Q)!;
    expect(match.event).toBe("FC Augsburg vs. 1. FC Köln");
    expect(match.fixtureDate).toBe("2026-12-05");
    expect(match.market.question).toBe("Will FC Augsburg win on 2026-12-05?");
    expect(match.market.closed).toBe(true);
    expect(match.market.umaStatus).toBe("resolved");
    expect(match.outcome).toBe("yes");
    expect(match.fixtures).toBe(2);
    expect(match.others).toEqual([{ date: "2026-02-27", outcome: "yes" }]);
  });
  it("orders fixtures by when they settled, never by kickoff", () => {
    // The February fixture's kickoff is earlier but it settled later here, so it is the most recent.
    const settledLater = markets.map((m) => m.question === "Will FC Augsburg win on 2026-02-27?"
      ? { ...m, closedTime: "2026-12-06 01:00:00+00" } : m);
    expect(eventTitleMatch(settledLater, BARE_Q)!.fixtureDate).toBe("2026-02-27");
  });
  it("refuses rather than promoting an older fixture when a newer one cannot be used", () => {
    // The December market now disagrees with itself about its date, so it cannot be used. It settled
    // later than the February one, so choosing February would present an older fixture as the most
    // recent: nothing is selected instead.
    const inconsistent = markets.map((m) => m.question === "Will FC Augsburg win on 2026-12-05?"
      ? { ...m, endDate: "2026-12-04T14:30:00Z" } : m);
    expect(() => eventTitleMatch(inconsistent, BARE_Q)).toThrowError(/cannot be used because its question date/);
  });
  it("skips a pair that is not a clean 1/0 instead of resolving it or refusing", () => {
    const unclear = markets.map((m) => m.question === "Will FC Augsburg win on 2026-12-05?"
      ? { ...m, prices: ["0.5", "0.5"] } : m);
    expect(eventTitleMatch(unclear, BARE_Q)!.fixtureDate).toBe("2026-02-27");
  });
  it("reports two closed fixtures on the same date even when they settled at different times", () => {
    const sameDate = markets.map((m) => m.question === "Will FC Augsburg win on 2026-02-27?"
      ? { ...m, question: "Will FC Augsburg win on 2026-12-05?", endDate: "2026-12-05T14:30:00Z" } : m);
    expect(() => eventTitleMatch(sameDate, BARE_Q)).toThrowError(/more than one closed fixture falls on 2026-12-05/);
  });
  it("an open fixture is never selected", () => {
    const openOnly = markets.filter((m) => !m.closed);
    expect(eventTitleMatch(openOnly, BARE_Q)).toBeNull();
  });
  it("two closed fixtures that settled at the same time are reported, never picked", () => {
    const sameMoment = markets.map((m) => (m.closed ? { ...m, closedTime: "2026-12-05 16:38:23+00" } : m));
    expect(() => eventTitleMatch(sameMoment, BARE_Q)).toThrowError(/equally recent/);
  });
  it("a question with no win predicate is not matched this way", () => {
    expect(eventTitleMatch(markets, "Does the condition hold: will it rain tomorrow?")).toBeNull();
  });
  it("says so when another closed fixture resolved the other way", () => {
    const agree = eventTitleMatch(markets, BARE_Q)!;
    expect(fixtureNote(agree)).toContain("FC Augsburg vs. 1. FC Köln");
    expect(fixtureNote(agree)).toContain("2026-12-05");
    expect(fixtureNote(agree)).not.toContain("the other way");
    const disagreeing = markets.map((m) => m.question === "Will FC Augsburg win on 2026-02-27?"
      ? { ...m, prices: ["0", "1"] } : m);
    const note = fixtureNote(eventTitleMatch(disagreeing, BARE_Q)!);
    expect(note).toContain("resolved the other way");
    expect(note).toContain("2026-02-27 (resolved NO)");
  });
});

describe("the graded shape end to end", () => {
  it("answers the Augsburg question and names the fixture and its date in the prose", async () => {
    const calls = stubSearches();
    const out: any = await handleEventOutcome({ event: WRAPPER_Q });
    expect(calls[0]).toContain(encodeURIComponent(BARE_Q));
    expect(out.outcome).toBe("yes");
    expect(out.resolved_yes).toBe(true);
    expect(out.event).toBe("Will FC Augsburg win on 2026-12-05?");
    expect(out.verdict).toBe("verified");
    expect(String(out.answer)).toContain("FC Augsburg vs. 1. FC Köln");
    expect(String(out.answer)).toContain("2026-12-05");
    expect(String(out.answer)).toContain("selected by fixture");
    expect(String(out.answer)).not.toContain("the other way");
  });
  it("still uses the stripped search's body when the raw search is the one that fails", async () => {
    vi.stubGlobal("fetch", async (input: any) => {
      const url = String(typeof input === "string" ? input : input.url);
      const q = new URL(url).searchParams.get("q") ?? "";
      if (q === BARE_Q) return new Response(questionBody, { status: 200 });
      if (q === WRAPPER_Q) throw new Error("raw search unreachable");
      throw new Error(`unexpected upstream call in this test: ${url}`);
    });
    const out: any = await handleEventOutcome({ event: WRAPPER_Q });
    expect(out.outcome).toBe("yes");
    expect(out.event).toBe("Will FC Augsburg win on 2026-12-05?");
  });
});

// The resolved path stays byte for byte. This string was produced by the base build c1a7e68 for a
// question-matched resolution (the Kane fixture above), written to a file there and copied in here
// unchanged: if this test ever needs editing to pass, the change under review has altered a resolved
// answer and must be held, not fitted.
describe("a question-matched resolution is byte for byte what the base build served", () => {
  it("serves the same answer string as c1a7e68", async () => {
    const search = readFileSync(join(__dirname, "fixtures/event-outcome/polymarket-kane-top3-search.json"), "utf8");
    vi.stubGlobal("fetch", async () => new Response(search, { status: 200 }));
    const out: any = await handleEventOutcome({ event: "Will Harry Kane finish in the top 3 of the 2026 Ballon d'Or?" });
    const base = readFileSync(join(__dirname, "fixtures/event-outcome/kane-resolved-answer-at-base.txt"), "utf8");
    expect(String(out.answer)).toBe(base);
  });
});
