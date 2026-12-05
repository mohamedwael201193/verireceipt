import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
import { saveReceipt } from "../src/core/storage";
import { handleAcademicSearch, quotedTitle, sameTitle, titleScopeSentence } from "../src/handlers/academicSearch";
import { resetOpenAlexForTests } from "../src/handlers/openAlexAcademic";
import { resetAcademicCacheForTests } from "../src/handlers/academicSourceCache";

// Real question from the epoch-119 ACADEMIC_SEARCH_GENERAL request (receipt evidence, 2026-12-05).
const question = readFileSync("tests/fixtures/academic-quoted-title/question-epoch119.txt", "utf8").trim();
// Real Crossref capture for that title (query.bibliographic, rows=3, retrieved 2026-12-05). Unedited.
const crossrefBody = readFileSync("tests/fixtures/academic-quoted-title/crossref-title-20261205.json", "utf8");
// Real OpenAlex body already used by the academic suites (retrieved 2026-11-25).
const openAlexBody = readFileSync("tests/fixtures/openalex-works-20261125.json", "utf8");
const TITLE = "A New Method For Microcapsule Characterization: Use Of Fluorogenic Genipin To Characterize Polymeric Microcapsule Membranes";

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); resetOpenAlexForTests(); resetAcademicCacheForTests(); });

/** OpenAlex refuses, so the answer comes from the Crossref path with the real capture. */
function stubCrossref(): string[] {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (u: unknown) => {
    const url = String(u);
    seen.push(url);
    if (url.includes("api.openalex.org")) throw new Error("openalex down");
    return new Response(crossrefBody);
  });
  return seen;
}
function stubOpenAlex(): string[] {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (u: unknown) => { seen.push(String(u)); return new Response(openAlexBody); });
  return seen;
}
const crossrefSearch = (url: string) => decodeURIComponent(new URL(url).searchParams.get("query.bibliographic") ?? "");
const openAlexSearch = (url: string) => decodeURIComponent(new URL(url).searchParams.get("search") ?? "");
const evidenceOf = () => JSON.parse(String(vi.mocked(saveReceipt).mock.calls[0][1])) as Record<string, unknown>;

describe("quotedTitle", () => {
  it("reads a straight-quoted title and drops the sentence's own full stop inside the quotes", () => {
    expect(quotedTitle(question)).toBe(TITLE);
  });
  it("reads curly double quotes the same way", () => {
    expect(quotedTitle("Which paper is \u201cAttention Is All You Need\u201d about?")).toBe("Attention Is All You Need");
    expect(quotedTitle("Which paper is \u201eAttention Is All You Need\u201c about?")).toBe("Attention Is All You Need");
  });
  it("ignores a quoted fragment that is too short to be a title", () => {
    expect(quotedTitle('They said "the note" was lost and asked for a summary')).toBeNull();
    expect(quotedTitle('A paper called "Deep Learning" is not long enough to name')).toBeNull();
  });
  it("reads no title when the question quotes nothing, and never reads single quotes", () => {
    expect(quotedTitle("What are the best papers on graph neural networks?")).toBeNull();
    expect(quotedTitle("What did O'Brien write about microcapsules and genipin membranes?")).toBeNull();
  });
  it("never reads a title across two separate quoted words", () => {
    expect(quotedTitle('What do "LLMs" mean for the future of "work"?')).toBeNull();
    expect(quotedTitle('"AI" has changed how we think about "work" today')).toBeNull();
  });
  it("needs 12 characters: a short quoted phrase is prose, not a title", () => {
    expect(quotedTitle('What does the paper "AI in HR" say about hiring?')).toBeNull();
    expect(quotedTitle('What does the paper "AI in HR work" say about hiring?')).toBe("AI in HR work");
  });
  it("takes the longest quoted span when a question quotes twice", () => {
    expect(quotedTitle('Compare "A Short Paper" with "A Considerably Longer Paper Title Here"')).toBe("A Considerably Longer Paper Title Here");
  });
});

describe("ACADEMIC_SEARCH_GENERAL quoted titles", () => {
  it("searches the quoted title, not the question, and says so in the answer and the receipt", async () => {
    const seen = stubCrossref();
    const out = await handleAcademicSearch({ query: question }) as Record<string, any>;
    const crossrefUrl = seen.find((u) => u.includes("api.crossref.org"));
    expect(crossrefUrl).toBeTruthy();
    expect(crossrefSearch(String(crossrefUrl))).toBe(TITLE.toLowerCase());
    expect(crossrefSearch(String(crossrefUrl))).not.toContain("include its DOI citation");
    expect(out.search_scope).toBe("quoted_title");
    expect(out.quoted_title).toBe(TITLE);
    expect(String(out.answer)).toContain(`The question quoted a title, so the search used that title: "${TITLE}".`);
    expect(String(out.answer)).not.toContain("longer than the search slot");
    const ev = evidenceOf();
    expect(ev).toMatchObject({ search_scope: "quoted_title", quoted_title: TITLE });
    expect(ev.query_truncated).toBeUndefined();
  });
  it("returns the record the index holds for that title, with its real DOI", async () => {
    stubCrossref();
    const out = await handleAcademicSearch({ query: question }) as Record<string, any>;
    const papers = out.papers as Array<{ title: string; doi: string }>;
    expect(papers.length).toBeGreaterThan(0);
    expect(sameTitle(papers[0].title, TITLE)).toBe(true);
    expect(papers[0].doi).toBe("10.1385/abab:134:3:207");
    expect(String(out.answer)).not.toContain("not an exact title match");
  });
  it("says the top record is not an exact title match rather than passing a near match off as the paper", async () => {
    stubCrossref();
    const out = await handleAcademicSearch({ query: 'Find the paper titled "A Title That No Index Holds Anywhere At All" and its DOI' }) as Record<string, any>;
    expect(String(out.answer)).toContain("The index's top record is a different title, so this is the closest record it holds, not an exact title match.");
    expect(out.papers.length).toBeGreaterThan(0);
  });
  it("a word like New inside the quoted title does not switch the search to the recent window", async () => {
    stubCrossref();
    const out = await handleAcademicSearch({ query: question }) as Record<string, any>;
    expect(out.recent_window).toBeUndefined();
    expect(String(out.answer)).not.toContain("Recent publication window");
    expect((out.papers as Array<{ publication_year: number | null }>)[0].publication_year).toBe(2006);
  });
  it("a question that asks for recent work outside the quotes still gets the recent window", async () => {
    stubCrossref();
    const out = await handleAcademicSearch({ query: `${question} Compare the latest follow-up work.` }) as Record<string, any>;
    expect(out.recent_window).toBeTruthy();
    expect(String(out.answer)).toContain("Recent publication window");
  });
  it("a quoted title longer than the search slot is cut, flagged and never claimed as a full-title search", async () => {
    // Synthetic title, labelled: long enough to exceed the 256-byte slot, built from ordinary words.
    const longTitle = Array.from({ length: 26 }, (_, i) => `microcapsule${i}`).join(" ");
    expect(Buffer.byteLength(longTitle, "utf8")).toBeGreaterThan(256);
    stubCrossref();
    const out = await handleAcademicSearch({ query: `Find the paper titled "${longTitle}" and give its DOI` }) as Record<string, any>;
    expect(out.query_truncated).toBe(true);
    expect(Buffer.byteLength(String(out.used_query), "utf8")).toBeLessThanOrEqual(256);
    expect(longTitle.startsWith(String(out.used_query))).toBe(true);
    const answer = String(out.answer);
    expect(answer).toContain(`longer than the search slot (${Buffer.byteLength(longTitle, "utf8")} bytes)`);
    expect(answer).toContain("do not answer the full title");
    expect(answer).not.toContain("The question quoted a title, so the search used that title");
    const ev = evidenceOf();
    expect(ev).toMatchObject({ search_scope: "quoted_title", query_truncated: true });
  });
  it("searches the quoted title on the OpenAlex path too", async () => {
    const seen = stubOpenAlex();
    const out = await handleAcademicSearch({ query: question }) as Record<string, any>;
    expect(openAlexSearch(seen[0])).toBe(TITLE.toLowerCase());
    expect(String(out.answer).startsWith(`The question quoted a title, so the search used that title: "${TITLE}".`)).toBe(true);
    expect(out.search_scope).toBe("quoted_title");
  });
  it("leaves a question with no quoted title exactly as it was: whole text searched, no scope sentence", async () => {
    const seen = stubOpenAlex();
    const q = "What are the best papers on graph neural networks?";
    const out = await handleAcademicSearch({ query: q }) as Record<string, any>;
    expect(openAlexSearch(seen[0])).toBe("graph neural networks");
    expect(out.search_scope).toBeUndefined();
    expect(String(out.answer)).not.toContain("quoted a title");
  });
});

describe("sameTitle", () => {
  it("matches across accents, case and punctuation but not across different words", () => {
    expect(sameTitle("Caf\u00e9 Society", "Cafe Society")).toBe(true);
    expect(sameTitle("Cafe\u0301 Society", "Caf\u00e9 Society")).toBe(true);
    expect(sameTitle("Attention Is All You Need", "attention is all you need.")).toBe(true);
    expect(sameTitle("Caf\u00e9 Society", "Cafe Solitude")).toBe(false);
  });
  it("does not call an accented title a mismatch when the index holds the plain form", () => {
    expect(titleScopeSentence("Caf\u00e9 Society", "Cafe Society")).not.toContain("different title");
  });
});

describe("titleScopeSentence", () => {
  it("names the searched title and stays silent on a match, discloses on a miss, and never invents a top record", () => {
    const head = `The question quoted a title, so the search used that title: "${TITLE}". `;
    expect(titleScopeSentence(TITLE, TITLE)).toBe(head);
    expect(titleScopeSentence(TITLE, null)).toBe(head);
    expect(titleScopeSentence(TITLE, "Some Other Paper")).toBe(head + "The index's top record is a different title, so this is the closest record it holds, not an exact title match. ");
  });
});
