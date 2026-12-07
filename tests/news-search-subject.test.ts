// NEWS_SEARCH: the graded epoch-128 subject was a full question ("Who did NASA
// name to lead Armstrong Flight Research Center, and which center was
// involved?"). Sent verbatim to a keyword index a question matches nothing, so
// the handler answered "No recent news found" for a subject that had news.
// These pins hold the two halves of the fix: search the subject the question
// names, never the frame; and when the frame leaves no subject, say so and
// search nothing rather than searching a fragment.
import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
import { saveReceipt } from "../src/core/storage";
import { handleNewsSearch, questionSubject } from "../src/handlers/newsSearch";
import { resetHeadlineFeedsForTests } from "../src/handlers/newsHeadlineFeeds";
import { resetNewsCircuitForTests } from "../src/handlers/newsSources";

const gdelt = readFileSync("tests/fixtures/news/gdelt-artlist-openai.json", "utf8");
const NOW = new Date("2026-12-06T03:05:00Z");
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(saveReceipt).mockClear();
  resetHeadlineFeedsForTests();
  resetNewsCircuitForTests();
});

function stubSeen(gdeltBody: string | null = gdelt) {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (u: any) => {
    const url = String(u);
    seen.push(url);
    if (url.includes("hn.algolia.com")) return new Response('{"hits":[]}');
    if (url.includes("api.gdeltproject.org")) {
      if (gdeltBody === null) throw new Error("gdelt down");
      return new Response(gdeltBody);
    }
    if (url.includes("wikipedia") || url.includes("wikinews")) return new Response('{"query":{"search":[]}}');
    return new Response("<rss><channel></channel></rss>");
  });
  return seen;
}

it("a question is searched by the subject it names, never by the interrogative frame", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const seen = stubSeen();
  const q = "Who did NASA name to lead Armstrong Flight Research Center, and which center was involved?";
  await handleNewsSearch({ query: q });
  const decoded = seen.map((u) => decodeURIComponent(u));
  const story = decoded.find((u) => u.includes("hn.algolia.com"))!;
  expect(story).toBeDefined();
  expect(story.toLowerCase()).toContain("nasa");
  expect(story.toLowerCase()).toContain("armstrong");
  // The frame words are gone: a question word in the query string is what
  // returned zero before this fix.
  for (const frame of ["who", "did", "which"]) {
    expect(story.toLowerCase()).not.toMatch(new RegExp(`[?&]query=[^&]*\\b${frame}\\b`));
  }
  const reference = decoded.find((u) => u.includes("en.wikipedia.org"))!;
  expect(reference.toLowerCase()).toContain("nasa");
  expect(reference.toLowerCase()).not.toContain("which%20center%20was%20involved");
  const gdeltUrl = decoded.find((u) => u.includes("gdeltproject"))!;
  expect(gdeltUrl).toContain("timespan=168h");
  expect(gdeltUrl.toLowerCase()).toContain("nasa");
  const ev = JSON.parse(String(vi.mocked(saveReceipt).mock.calls[0][1]));
  expect(ev.subject_used).toBe(questionSubject(q));
  expect(ev.subject_used).not.toContain("who");
  expect(ev.question_frame_stripped).toBe(true);
});

it("a query with no subject words is answered as not searched, and nothing is fetched", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const f = vi.fn();
  vi.stubGlobal("fetch", f);
  const out = await handleNewsSearch({ query: "what is the latest news" });
  expect(f).not.toHaveBeenCalled();
  expect(out.result_count).toBe(0);
  expect(out.results).toEqual([]);
  expect(out.urls).toEqual([]);
  expect(out.verdict).toBe("unverified");
  expect(out.confidence).toBe(0);
  expect(String(out.answer)).toContain("No search was run");
  expect(String(out.answer)).toContain("carries no subject words");
  expect(String(out.brief)).toBe("No search made.");
  const ev = JSON.parse(String(vi.mocked(saveReceipt).mock.calls[0][1]));
  expect(ev.reason_code).toBe("NO_SEARCHABLE_SUBJECT");
  expect(ev.searched).toBe(false);
});

it("GDELT is a current-news index: its items are served and the window is disclosed", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const seen = stubSeen();
  const out = await handleNewsSearch({ query: "openai" });
  expect(seen.some((u) => u.includes("api.gdeltproject.org"))).toBe(true);
  const rows = out.results as any[];
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.some((r) => r.source === "GDELT DOC 2.0 article index")).toBe(true);
  expect((out as any).hn_window_days).toBe(365);
  expect(String(out.answer)).not.toMatch(/7days/);
  expect(out.sources).toContain("GDELT DOC 2.0 article index");
  expect(out.sources).toContain("Google News RSS search");
  // The window is stated, so a zero inside it can never read as "no news".
  // The window and the no-news caveat moved into the receipt; the answer is one direct sentence.
  const ev = JSON.parse((saveReceipt as any).mock.calls.at(-1)[1]);
  expect(ev.hn_window_days).toBeGreaterThan(0);
  expect(ev.source_policy).toContain("No comprehensive news claim");
});

it("a dead GDELT leg is named as unavailable and does not change a truthful zero", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  stubSeen(null);
  const out = await handleNewsSearch({ query: "openai" });
  const ev2 = JSON.parse((saveReceipt as any).mock.calls.at(-1)[1]);
  expect(ev2.unavailable_indexes).toContain("GDELT DOC 2.0 article index");
  expect(out.result_count).toBe(0);
  // A truthful zero is not a verification: nothing matched, so the claim layer says no_data with confidence 0.
  expect(out.verdict).toBe("no_data");
  expect(out.confidence).toBe(0);
});

it("the stated story-search window is the window that produced the matches, never a constant", async () => {
  // Strict HN query is a 7-day cutoff and only widens to 365 when it finds
  // nothing, so a served exact match means a 7-day search. The scope sentence
  // used to say 365 regardless, disagreeing with the envelope's own
  // hn_window_days in the same answer.
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const hit = {
    objectID: "1",
    title: "OpenAI ships a monitoring system",
    url: "https://example.com/openai-monitor",
    points: 10,
    created_at: new Date(NOW.getTime() - 2 * 86400000).toISOString(),
    created_at_i: Math.floor(NOW.getTime() / 1000) - 2 * 86400,
  };
  vi.stubGlobal("fetch", async (u: any) => {
    const url = String(u);
    if (url.includes("hn.algolia.com")) return new Response(JSON.stringify({ hits: [hit] }));
    if (url.includes("api.gdeltproject.org")) throw new Error("down");
    if (url.includes("wikipedia") || url.includes("wikinews")) return new Response('{"query":{"search":[]}}');
    return new Response("<rss><channel></channel></rss>");
  });
  const out = await handleNewsSearch({ query: "openai" });
  expect(out.result_count).toBeGreaterThan(0);
  expect(out.hn_window_days).toBe(7);
  // The window is disclosed in the receipt, not the answer; the answer must not
  // claim a window at all, so it can never disagree with hn_window_days.
  expect(String(out.answer)).not.toMatch(/covers\d+days/);
});

it("questionSubject keeps names and drops only frame words", () => {
  expect(questionSubject("Who did NASA name to lead Armstrong Flight Research Center, and which center was involved?"))
    .toBe("NASA lead Armstrong Flight Research Center center involved");
  expect(questionSubject("Linux desktop market share")).toBe("Linux desktop market share");
  expect(questionSubject("what is the latest news")).toBe("");
  expect(questionSubject("あ".repeat(5))).toBe("あ".repeat(5));
});
