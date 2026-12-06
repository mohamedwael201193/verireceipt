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
    expect(() => eventTitleMatch(inconsistent, BARE_Q)).toThrowError(/settled later than the one that would be selected/);
  });
  it("skips a pair that is not a clean 1/0 instead of resolving it or refusing", () => {
    const unclear = markets.map((m) => m.question === "Will FC Augsburg win on 2026-12-05?"
      ? { ...m, prices: ["0.5", "0.5"] } : m);
    expect(eventTitleMatch(unclear, BARE_Q)!.fixtureDate).toBe("2026-02-27");
  });
  it("reports two closed fixtures on the same date when they resolved differently", () => {
    const sameDate = markets.map((m) => m.question === "Will FC Augsburg win on 2026-02-27?"
      ? { ...m, question: "Will FC Augsburg win on 2026-12-05?", endDate: "2026-12-05T14:30:00Z", prices: ["0", "1"] } : m);
    expect(() => eventTitleMatch(sameDate, BARE_Q)).toThrowError(/did not resolve the same way/);
  });
  it("does not refuse two fixtures on the same date that agree, or one fixture listed twice", () => {
    const agree = markets.map((m) => m.question === "Will FC Augsburg win on 2026-02-27?"
      ? { ...m, question: "Will FC Augsburg win on 2026-12-05?", endDate: "2026-12-05T14:30:00Z" } : m);
    expect(eventTitleMatch(agree, BARE_Q)!.fixtureDate).toBe("2026-12-05");
    const listed = markets.find((m) => m.question === "Will FC Augsburg win on 2026-12-05?")!;
    const twice = [...markets, { ...listed }];
    expect(eventTitleMatch(twice, BARE_Q)!.market.question).toBe("Will FC Augsburg win on 2026-12-05?");
  });
  it("counts a skipped unclear fixture in the note instead of claiming the body held one", () => {
    const unclear = markets.map((m) => m.question === "Will FC Augsburg win on 2026-12-05?"
      ? { ...m, prices: ["0.5", "0.5"] } : m);
    const note = fixtureNote(eventTitleMatch(unclear, BARE_Q)!);
    expect(note).toContain("the search holds 2 closed fixtures");
    expect(note).toContain("not a clean yes/no");
  });
  it("an open fixture is never selected", () => {
    const openOnly = markets.filter((m) => !m.closed);
    expect(eventTitleMatch(openOnly, BARE_Q)).toBeNull();
  });
  it("two closed fixtures that settled at the same time are reported, never picked", () => {
    const sameMoment = markets.map((m) => (m.closed ? { ...m, closedTime: "2026-12-05 16:38:23+00" } : m));
    expect(() => eventTitleMatch(sameMoment, BARE_Q)).toThrowError(/settled at the same moment/);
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

// The body below is the real gamma public-search response for "Wolfsburg", retrieved 2026-12-06. It
// carries one closed Wolfsburg fixture (2026-05-09) and twenty-two closed mayoral-election markets
// whose event title and question both contain the town's name but whose question carries no date at
// all. Those are not fixtures that contradict themselves, and they must not be able to block the one
// fixture that answers the question.
const wolfsburgBody = readFileSync(join(__dirname, "fixtures/event-outcome/wolfsburg-short-subject-search.json"), "utf8");
const SHORT_Q = "Wolfsburg wins this match outright at full time";
const LONG_Q = "VfL Wolfsburg wins this match outright at full time";

describe("a subject named without its club prefix, on a body full of undated markets", () => {
  const markets = parseSearch(wolfsburgBody);
  it("the recorded body is what this file claims", () => {
    expect(markets.length).toBe(28);
    const closed = markets.filter((m) => m.closed && m.umaStatus === "resolved");
    expect(closed.length).toBe(25);
    expect(closed.filter((m) => /mayoral election/.test(m.question)).length).toBe(22);
  });
  it("resolves the short form instead of refusing on the undated election markets", () => {
    const match = eventTitleMatch(markets, SHORT_Q)!;
    expect(match).not.toBeNull();
    expect(match.event).toBe("VfL Wolfsburg vs. FC Bayern München");
    expect(match.fixtureDate).toBe("2026-05-09");
    expect(match.market.question).toBe("Will VfL Wolfsburg win on 2026-05-09?");
    expect(match.outcome).toBe("no");
    expect(match.fixtures).toBe(1);
    expect(match.excluded).toBe(0);
  });
  it("resolves the long form the same way", () => {
    const match = eventTitleMatch(markets, LONG_Q)!;
    expect(match.fixtureDate).toBe("2026-05-09");
    expect(match.outcome).toBe("no");
  });
  it("the served note names the fixture and does not enumerate the rest", () => {
    const note = fixtureNote(eventTitleMatch(markets, SHORT_Q)!);
    expect(note).toContain("the search holds one closed fixture");
    expect(note).toContain("2026-05-09");
    expect(note).not.toContain("mayoral");
  });
});

// The reviewer's regression, end to end: the raw search returns a junk body, the stripped search
// returns the real Wolfsburg body, and the short form must answer rather than refuse.
describe("the short subject form answers through the handler", () => {
  it("serves NO for 2026-05-09 instead of an ambiguity naming the election markets", async () => {
    const wrapped = "Does the condition hold: Wolfsburg wins this match outright at full time?";
    const stripped = "Wolfsburg wins this match outright at full time";
    vi.stubGlobal("fetch", async (input: any) => {
      const url = String(typeof input === "string" ? input : input.url);
      const q = new URL(url).searchParams.get("q") ?? "";
      if (q === stripped) return new Response(wolfsburgBody, { status: 200 });
      if (q === wrapped) return new Response(wrapperBody, { status: 200 });
      throw new Error(`unexpected upstream call in this test: ${url}`);
    });
    const out: any = await handleEventOutcome({ event: wrapped });
    expect(out.outcome).toBe("no");
    expect(out.resolved_yes).toBe(false);
    expect(out.verdict).toBe("verified");
    expect(out.event).toBe("Will VfL Wolfsburg win on 2026-05-09?");
    expect(String(out.answer)).toContain("2026-05-09");
    expect(String(out.answer)).toContain("VfL Wolfsburg vs. FC Bayern M");
    expect(String(out.answer)).not.toContain("mayoral");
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
