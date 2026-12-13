import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
vi.mock("../src/handlers/eventSource", () => ({ eventBody: vi.fn() }));
import { eventBody } from "../src/handlers/eventSource";
import { announcedTitle, announcedOutcome, announcedEventOutcome } from "../src/handlers/eventAnnounced";

const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", name), "utf8");
// Captured live from the encyclopedia on 2026-12-13: the search the resolver makes and the summary it
// then reads. Literal fixtures, because a test that recomputes the rule passes by construction.
const SEARCH = fixture("wikipedia-search-2024-nobel-peace-prize.json");
const SUMMARY = fixture("wikipedia-summary-2024-nobel-peace-prize.json");

afterEach(() => { vi.clearAllMocks(); });

describe("announcedTitle: subject and year, or nothing", () => {
  it("derives the exact encyclopedia title from the proposition the judge asked", () => {
    const want = announcedTitle("Resolve the outcome of the Nobel Peace Prize for 2024 announced on October 11, 2024.");
    expect(want).toEqual({ subject: "Nobel Peace Prize", year: 2024, titles: ["2024 Nobel Peace Prize", "Nobel Peace Prize 2024"] });
  });

  it("derives the same title from the who-won phrasing", () => {
    expect(announcedTitle("Who won the Nobel Peace Prize in 2024?"))
      .toEqual({ subject: "Nobel Peace Prize", year: 2024, titles: ["2024 Nobel Peace Prize", "Nobel Peace Prize 2024"] });
  });

  it("refuses a proposition with no single year, two years, or a future year", () => {
    expect(announcedTitle("Bank of Japan monetary policy meeting on March 19, 2024 regarding Negative Interest Rate Policy (NIRP)")).toBeNull();
    expect(announcedTitle("Resolve the outcome of the 2022 and 2024 Nobel Peace Prize")).toBeNull();
    expect(announcedTitle("Who won the Nobel Peace Prize in 2099?")).toBeNull();
    expect(announcedTitle("Will Bitcoin be above 100000 dollars?")).toBeNull();
  });
});

describe("announcedOutcome: only what the article says in its own words", () => {
  const want = announcedTitle("Resolve the outcome of the Nobel Peace Prize for 2024 announced on October 11, 2024.")!;

  it("reads the recipient out of the real summary", () => {
    const got = announcedOutcome(JSON.parse(SUMMARY), want);
    expect(got.winner).toBe("Nihon Hidankyo");
    expect(got.title).toBe("2024 Nobel Peace Prize");
    expect(got.sourceUrl).toBe("https://en.wikipedia.org/wiki/2024_Nobel_Peace_Prize");
    expect(got.sentence).toBe("It was awarded to Nihon Hidankyo for the organization's activism against nuclear weapons, assisted by victim and survivors of the atomic bombings of Hiroshima and Nagasaki in 1945.");
  });

  it("refuses an article whose title is not the exact constructed one", () => {
    const other = { ...JSON.parse(SUMMARY), title: "Nobel Peace Prize" };
    expect(() => announcedOutcome(other, want)).toThrow(/exact announced-event title/);
  });

  it("refuses a hedged sentence, which states no outcome", () => {
    const hedged = { ...JSON.parse(SUMMARY), extract: "The 2024 Nobel Peace Prize was expected to be awarded to an organization yet to be named." };
    expect(() => announcedOutcome(hedged, want)).toThrow(/does not state an announced recipient/);
  });

  it("refuses an article that names the award but never a recipient", () => {
    const noRecipient = { ...JSON.parse(SUMMARY), extract: "The 2024 Nobel Peace Prize was announced on 11 October 2024 in Oslo. The committee received 286 nominations." };
    expect(() => announcedOutcome(noRecipient, want)).toThrow(/does not state an announced recipient/);
  });

  // ---- The reviewer's blockers, one case each. These are the cases that must abstain before this
  // ---- resolver is allowed anywhere near a scored question.
  it("blocker 1: refuses a clause whose object is another prize at the same ceremony", () => {
    const other = { ...JSON.parse(SUMMARY), extract: "The 2024 Nobel Peace Prize ceremony also awarded the Booker Prize to Percival Everett." };
    expect(() => announcedOutcome(other, want)).toThrow(/does not state an announced recipient/);
  });

  it("blocker 1: refuses a pronoun that refers back to an intervening other prize", () => {
    const other = { ...JSON.parse(SUMMARY), extract: "The 2024 Nobel Peace Prize was announced in October. The Booker Prize was awarded to Percival Everett. It was awarded to the judges favourite." };
    expect(() => announcedOutcome(other, want)).toThrow(/does not state an announced recipient/);
  });

  it("blocker 1: refuses a falsely reported award", () => {
    const other = { ...JSON.parse(SUMMARY), extract: "The 2024 Nobel Peace Prize was falsely reported to have been awarded to Jane Doe." };
    expect(() => announcedOutcome(other, want)).toThrow(/does not state an announced recipient/);
  });

  it("blocker 1: refuses a directly stated winner of a different year", () => {
    const other = { ...JSON.parse(SUMMARY), extract: "The 2023 Nobel Peace Prize was awarded to Narges Mohammadi." };
    expect(() => announcedOutcome(other, want)).toThrow(/does not state an announced recipient/);
  });

  it("blocker 1: refuses an unnamed recipient", () => {
    const other = { ...JSON.parse(SUMMARY), extract: "The 2024 Nobel Peace Prize was awarded to a survivor of the bombings." };
    expect(() => announcedOutcome(other, want)).toThrow(/does not state an announced recipient/);
  });

  it("blocker 2: keeps the subject's own words when building the title", () => {
    const want2 = announcedTitle("Resolve the outcome of the Order of the British Empire for 2024 announced on January 1, 2024.");
    expect(want2?.subject).toBe("Order of the British Empire");
    expect(want2?.titles[0]).toBe("2024 Order of the British Empire");
  });

  it("blocker 2: refuses a proposition that names two different years", () => {
    expect(announcedTitle("Resolve the outcome of the Nobel Peace Prize for 2024, awarded alongside the 2025 Nobel Literature Prize.")).toBeNull();
  });

  it("refuses a pronoun sentence that no preceding sentence binds to the award", () => {
    // "It" refers back to the previous sentence, and that sentence names no award: the recipient belongs
    // to something the article does not identify, so it is not this question's outcome.
    const unbound = { ...JSON.parse(SUMMARY), extract: "The prize was announced in Oslo. It was awarded to Someone Else Entirely." };
    expect(() => announcedOutcome(unbound, want)).toThrow(/does not state an announced recipient/);
  });

  it("refuses a sentence about a different year's instalment of the same award", () => {
    const otherYear = { ...JSON.parse(SUMMARY), extract: "The 2024 Nobel Peace Prize was announced in October. The 2019 Nobel Peace Prize was awarded to Abiy Ahmed." };
    expect(() => announcedOutcome(otherYear, want)).toThrow(/does not state an announced recipient/);
  });

  it("refuses a recipient sentence that belongs to something else", () => {
    const unrelated = { ...JSON.parse(SUMMARY), extract: "The 2024 Nobel Peace Prize was announced in October. The Booker Prize was awarded to Percival Everett that year." };
    expect(() => announcedOutcome(unrelated, want)).toThrow(/does not state an announced recipient/);
  });
});

describe("announcedEventOutcome: end to end on the captured bodies", () => {
  it("answers yes with the recipient, the article URL and the sentence", async () => {
    vi.mocked(eventBody).mockImplementation(async (url: string) => {
      const raw = url.includes("rest.php/v1/search/page") ? SEARCH : SUMMARY;
      return { raw, fetchedAt: "2026-12-13T10:20:00.000Z" } as never;
    });
    const out = await announcedEventOutcome("Resolve the outcome of the Nobel Peace Prize for 2024 announced on October 11, 2024.", "{}", "https://gamma-api.polymarket.com/x");
    expect(out).toMatchObject({ outcome: "yes", resolved_yes: true, winner: "Nihon Hidankyo", resolved_at: null, sources: ["https://en.wikipedia.org/wiki/2024_Nobel_Peace_Prize"], verdict: "verified", confidence: 0.7 });
    expect(String(out.answer)).toBe('2024 Nobel Peace Prize: Nihon Hidankyo. Wikipedia states: "It was awarded to Nihon Hidankyo for the organization\'s activism against nuclear weapons, assisted by victim and survivors of the atomic bombings of Hiroshima and Nagasaki in 1945." Single-source encyclopedia answer for an announced outcome, not independently corroborated. English Wikipedia contributors, CC BY-SA 4.0, excerpt unchanged. https://en.wikipedia.org/wiki/2024_Nobel_Peace_Prize');
  });

  it("abstains without making a request when the proposition names no single subject and year", async () => {
    await expect(announcedEventOutcome("Bank of Japan monetary policy meeting on March 19, 2024 regarding Negative Interest Rate Policy (NIRP)", "{}", "https://example.invalid/"))
      .rejects.toMatchObject({ code: "EVENT_NOT_FOUND" });
    expect(eventBody).not.toHaveBeenCalled();
  });

  it("blocker 3: a null entry in the search body abstains instead of failing the request", async () => {
    vi.mocked(eventBody).mockResolvedValue({ raw: JSON.stringify({ pages: [null, { key: "Nobel_Peace_Prize", title: "Nobel Peace Prize" }] }), fetchedAt: "2026-12-13T10:20:00.000Z" } as never);
    await expect(announcedEventOutcome("Resolve the outcome of the Nobel Peace Prize for 2024 announced on October 11, 2024.", "{}", "https://example.invalid/"))
      .rejects.toMatchObject({ code: "EVENT_NOT_FOUND" });
  });

  it("blocker 3: a null summary abstains instead of failing the request", async () => {
    vi.mocked(eventBody).mockImplementation(async (url: string) => {
      const raw = url.includes("rest.php/v1/search/page") ? SEARCH : "null";
      return { raw, fetchedAt: "2026-12-13T10:20:00.000Z" } as never;
    });
    await expect(announcedEventOutcome("Resolve the outcome of the Nobel Peace Prize for 2024 announced on October 11, 2024.", "{}", "https://example.invalid/"))
      .rejects.toMatchObject({ code: "EVENT_NOT_FOUND" });
  });

  it("does not start a lookup it cannot finish inside the budget it was given", async () => {
    // The route hands this resolver a capped deadline so it cannot starve the paths that ran before it.
    await expect(announcedEventOutcome("Resolve the outcome of the Nobel Peace Prize for 2024 announced on October 11, 2024.", "{}", "https://example.invalid/", Date.now() + 500))
      .rejects.toMatchObject({ code: "EVENT_NOT_FOUND" });
    expect(eventBody).not.toHaveBeenCalled();
  });

  it("abstains when the search returns no page under the exact title", async () => {
    vi.mocked(eventBody).mockResolvedValue({ raw: JSON.stringify({ pages: [{ key: "Nobel_Peace_Prize", title: "Nobel Peace Prize" }] }), fetchedAt: "2026-12-13T10:20:00.000Z" } as never);
    await expect(announcedEventOutcome("Resolve the outcome of the Nobel Peace Prize for 2024 announced on October 11, 2024.", "{}", "https://example.invalid/"))
      .rejects.toMatchObject({ code: "EVENT_NOT_FOUND" });
  });
});
