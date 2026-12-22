// The query cap is ours, not a source's.
//
// newsSearch refused any query over 120 characters with 400 QUERY_TOO_LONG while none of the three upstream URL
// builders has a length constraint. The pool sends queries in the 100-124 range: "Coinbase Global, Inc. lawsuit OR
// investigation OR sanctions OR fine OR bankruptcy" is 124 characters and was refused, a guaranteed zero where an
// answer was available. The cap moves to 512 and the query passes through unchanged - truncation would answer a
// different question - while a query over the new cap still refuses with the same code.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/news-cap-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
import { handleNewsSearch, questionSubject, unwrapAskQuery, NEWS_QUERY_MAX_CHARS } from "../src/handlers/newsSearch";
import { resetNewsCircuitForTests } from "../src/handlers/newsSources";
import { resetHeadlineFeedsForTests } from "../src/handlers/newsHeadlineFeeds";

const hn = readFileSync(join(__dirname, "fixtures/news/hn-algolia-openai-7d.json"), "utf8");
const gnews = readFileSync(join(__dirname, "fixtures/news/gnews-rss-openai.xml"), "utf8");
const gdelt = readFileSync(join(__dirname, "fixtures/news/gdelt-artlist-openai.json"), "utf8");
const bbc = readFileSync(join(__dirname, "fixtures/news/bbc-world-rss.xml"), "utf8");

function stub(): ReturnType<typeof vi.fn> {
  const f = vi.fn(async (url: unknown) => {
    const u = String(url);
    if (u.includes("hn.algolia.com")) return new Response(hn, { status: 200 });
    if (u.includes("news.google.com")) return new Response(gnews, { status: 200 });
    if (u.includes("gdelt")) return new Response(gdelt, { status: 200 });
    return new Response(bbc, { status: 200 });
  });
  vi.stubGlobal("fetch", f);
  return f;
}

/** A query in the shape the pool sends, long enough to be over the OLD cap of 120 and well under the new one. The
 *  Coinbase string quoted in the brief is 81 characters and answers 200 on the live build, so it is not the
 *  reproduction; this is, and the mutation proof is that restoring 120 refuses it. */
const LONG_ASK =
  "Coinbase Global, Inc. lawsuit OR investigation OR sanctions OR fine OR bankruptcy OR enforcement action OR class action OR settlement";

describe("NEWS_SEARCH query cap", () => {
  it("answers a query over the old 120-character cap, with the query passed through unchanged", async () => {
    resetNewsCircuitForTests(); resetHeadlineFeedsForTests();
    const f = stub();
    expect(LONG_ASK.length).toBeGreaterThan(120);
    expect(LONG_ASK.length).toBeLessThanOrEqual(NEWS_QUERY_MAX_CHARS);
    const res = await handleNewsSearch({ query: LONG_ASK });
    // Not a refusal: the answer carries a sentence rather than a QUERY_TOO_LONG error.
    expect(String(res.answer ?? "")).not.toContain("QUERY_TOO_LONG");
    expect(res.answer).toBeTruthy();
    // Passed through unchanged, never truncated: the search URL carries the full subject the question yields.
    const subject = questionSubject(LONG_ASK);
    const urls = f.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes(encodeURIComponent(subject)))).toBe(true);
  });

  // UPDATED (22 Dec, parent ruling): this case used to require a refusal over the cap. The ruling is the other way - a
  // refusal is a certain zero and a disclosed prefix is a possible score - so the case now requires the truncation AND
  // the sentence that says it happened. Keeping the old assertion would have made the fix read as a regression.
  it("a query over the cap is shortened to the prefix and the answer says so", async () => {
    resetNewsCircuitForTests(); resetHeadlineFeedsForTests();
    const f = stub();
    const asked = "openai " + "x".repeat(600);
    const res = await handleNewsSearch({ query: asked });
    const served = String(res.answer ?? "");
    expect(served).not.toContain("QUERY_TOO_LONG");
    expect(served).toContain(`The query was shortened to its first ${NEWS_QUERY_MAX_CHARS} characters`);
    expect(served).toContain(`it was ${asked.length}`);
    expect(res.query_truncated).toBe(true);
    expect(res.query_length_asked).toBe(asked.length);
    expect(res.query_length_used).toBe(NEWS_QUERY_MAX_CHARS);
    // The prefix that was actually searched, not a reconstruction of it.
    const urls = f.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes(encodeURIComponent(questionSubject(asked.slice(0, NEWS_QUERY_MAX_CHARS)))))).toBe(true);
  });

  it("a query inside the cap carries no truncation sentence at all", async () => {
    resetNewsCircuitForTests(); resetHeadlineFeedsForTests();
    stub();
    const res = await handleNewsSearch({ query: LONG_ASK });
    expect(String(res.answer ?? "")).not.toContain("shortened to its first");
    expect(res.query_truncated).toBe(false);
    expect(res.query_length_used).toBe(LONG_ASK.length);
  });

  it("the cap is a number the sources can take, not a number that fits a URL", () => {
    expect(NEWS_QUERY_MAX_CHARS).toBe(512);
  });

  it("an ask wrapped in the node's envelope is searched for the INNER query, not the envelope text", async () => {
    resetNewsCircuitForTests(); resetHeadlineFeedsForTests();
    const f = stub();
    const inner = "Coinbase Global, Inc. lawsuit OR investigation OR sanctions OR fine OR bankruptcy";
    const envelopeAsk = '[intent] NEWS_SEARCH_GENERAL -> {"query":"' + inner + '"}';
    // The wrapper is longer than the ask it carries: 124 vs 81 for this pair, which is why the unwrap comes before the cap.
    expect(envelopeAsk.length).toBeGreaterThan(inner.length);
    const res = await handleNewsSearch({ query: envelopeAsk });
    expect(String(res.answer ?? "")).not.toContain("QUERY_TOO_LONG");
    const urls = f.mock.calls.map((c) => String(c[0]));
    // The search carries the inner query...
    expect(urls.some((u) => u.includes(encodeURIComponent(questionSubject(inner))))).toBe(true);
    // ...and never the envelope text, which would be a 200 answering a question nobody asked.
    expect(urls.some((u) => u.includes(encodeURIComponent("[intent]")) || u.includes("%5Bintent%5D"))).toBe(false);
    expect(urls.some((u) => u.includes("NEWS_SEARCH_GENERAL"))).toBe(false);
  });

  // REVIEWER F3 (22 Dec): the existing envelope case cannot tell the two orderings apart, because its wrapper (124) and
  // its inner query (81) are both under the cap, so unwrap-then-cap and cap-then-unwrap pass it identically. This pair
  // crosses the boundary: the INNER query is 499, comfortably under 512, while the WRAPPER is 543 and over it. If the
  // cap were applied before the unwrap, this ask would be refused for being too long; only unwrap-then-cap answers it.
  it("a wrapper OVER the cap around an inner query UNDER it is answered, which pins the order", async () => {
    resetNewsCircuitForTests(); resetHeadlineFeedsForTests();
    const f = stub();
    const inner = "openai ".repeat(72).slice(0, 498) + "x";
    const envelopeAsk = '[intent] NEWS_SEARCH_GENERAL -> {"query":"' + inner + '"}';
    // The inputs are asserted before the behaviour: a boundary case built with repeat and slice has to be looked at, or
    // it tests a string nobody has seen - the 513-that-was-512 mistake from earlier today.
    expect(inner.length).toBe(499);
    expect(envelopeAsk.length).toBe(543);
    expect(envelopeAsk.length).toBeGreaterThan(NEWS_QUERY_MAX_CHARS);
    expect(inner.length).toBeLessThan(NEWS_QUERY_MAX_CHARS);
    const unwrapped = unwrapAskQuery(envelopeAsk);
    expect(unwrapped.unwrapped).toBe(true);
    expect(unwrapped.query.length).toBe(499);
    const res = await handleNewsSearch({ query: envelopeAsk });
    expect(String(res.answer ?? "")).not.toContain("QUERY_TOO_LONG");
    const urls = f.mock.calls.map((c) => String(c[0]));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.some((u) => u.includes("NEWS_SEARCH_GENERAL"))).toBe(false);
  });

  it("a wrapper that carries no query is left as the literal string rather than guessed at", () => {
    const noQuery = '[intent] NEWS_SEARCH_GENERAL -> {"q_other":"x"}';
    expect(unwrapAskQuery(noQuery)).toEqual({ query: noQuery, unwrapped: false });
    const notJson = "[intent] NEWS_SEARCH_GENERAL -> not json";
    expect(unwrapAskQuery(notJson)).toEqual({ query: notJson, unwrapped: false });
    expect(unwrapAskQuery("plain query")).toEqual({ query: "plain query", unwrapped: false });
  });
});
