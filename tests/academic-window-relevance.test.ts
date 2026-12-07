// A publication window named in the question is a filter, and the question's
// scaffolding is not a search term. Fixtures are real OpenAlex bodies captured
// 2026-12-07 with the search string and window this code builds; the counts,
// years and titles in them are the index's own.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
import { academicDateWindow, handleAcademicSearch } from "../src/handlers/academicSearch";
import { resetOpenAlexForTests } from "../src/handlers/openAlexAcademic";
import { academicSearchTerms } from "../src/handlers/academicTerms";

const fixture = (name: string) => readFileSync(join(__dirname, "fixtures/academic", name), "utf8");
const gut = fixture("openalex-gut-microbiome-latest-20261207.json");
const crisprRecent = fixture("openalex-crispr-recent-20261207.json");
const crisprTwoYears = fixture("openalex-crispr-last-two-years-20261207.json");
const countOf = (body: string) => (JSON.parse(body) as { meta: { count: number } }).meta.count;

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-07T07:00:00Z"));
});
afterAll(() => { vi.useRealTimers(); });
afterEach(() => { vi.unstubAllGlobals(); resetOpenAlexForTests(); });

function stub(body: string): URL[] {
  const seen: URL[] = [];
  vi.stubGlobal("fetch", async (u: unknown) => { seen.push(new URL(String(u))); return new Response(body); });
  return seen;
}

describe("ACADEMIC_SEARCH_GENERAL publication window", () => {
  it.each([
    ["last two years", "Find peer-reviewed papers on CRISPR gene editing published in the last two years.", 2025, 2026],
    ["since a year", "Find papers on CRISPR gene editing since 2023", 2023, 2026],
    ["from a year", "Papers on CRISPR gene editing from 2024", 2024, 2026],
    ["a between range", "Papers on CRISPR gene editing between 2018 and 2020", 2018, 2020],
  ])("reads a window from %s", (_label, q, minYear, maxYear) => {
    expect(academicDateWindow(q, 2026)).toMatchObject({ minYear, maxYear });
  });
  it("reads no window where none was asked for, and never a year the index cannot hold", () => {
    expect(academicDateWindow("graph neural networks", 2026)).toBeNull();
    expect(academicDateWindow("Blade Runner 2049", 2026)).toBeNull();
    // Deliberate: a bare four-digit number is not a window. A title can carry one, and a
    // wrong window is a wrong answer with a receipt.
    expect(academicDateWindow("CRISPR gene editing 2024", 2026)).toBeNull();
    expect(academicDateWindow("2001: A Space Odyssey and the science of spaceflight", 2026)).toBeNull();
  });
  it("strips the question's scaffolding, not its topic", () => {
    expect(academicSearchTerms("Find recent peer-reviewed papers on CRISPR gene editing")).toBe("crispr gene editing");
    expect(academicSearchTerms("What are the latest studies on the gut microbiome and depression?")).toBe("gut microbiome and depression");
    expect(academicSearchTerms("graph neural networks")).toBe("graph neural networks");
  });

  it("a latest question searches the topic, filters the window, and keeps the index's own order", async () => {
    const seen = stub(gut);
    const out = await handleAcademicSearch({ query: "What are the latest studies on the gut microbiome and depression?" }) as Record<string, any>;
    expect(seen[0].searchParams.get("search")).toBe("gut microbiome and depression");
    expect(seen[0].searchParams.get("filter")).toBe("publication_year:2023-2026,cited_by_count:>0");
    expect(seen[0].searchParams.get("sort")).toBeNull();
    const titles = out.paper_titles as string[];
    expect(titles.length).toBe(5);
    expect(titles.every((t) => /gut microbiome|depress/i.test(t))).toBe(true);
    expect(out.total_matches).toBe(countOf(gut));
    expect(String(out.answer)).toContain("Publication window 2023-2026");
    expect(String(out.answer)).not.toContain("newest publication first");
    expect((out.brief as string).length).toBeLessThanOrEqual(80);
  });

  it("a recent question returns recent papers on the topic, not the newest loose match", async () => {
    const seen = stub(crisprRecent);
    const out = await handleAcademicSearch({ query: "Find recent peer-reviewed papers on CRISPR gene editing" }) as Record<string, any>;
    expect(seen[0].searchParams.get("search")).toBe("crispr gene editing");
    expect(seen[0].searchParams.get("sort")).toBeNull();
    const titles = out.paper_titles as string[];
    expect(titles.every((t) => /crispr/i.test(t))).toBe(true);
    expect((out.papers as { publication_year: number }[]).every((p) => p.publication_year >= 2023)).toBe(true);
  });

  it("the intent's own example question never answers with papers older than its window", async () => {
    const seen = stub(crisprTwoYears);
    const out = await handleAcademicSearch({ query: "Find peer-reviewed papers on CRISPR gene editing published in the last two years." }) as Record<string, any>;
    expect(seen[0].searchParams.get("search")).toBe("crispr gene editing");
    expect(seen[0].searchParams.get("filter")).toBe("publication_year:2025-2026,cited_by_count:>0");
    const papers = out.papers as { publication_year: number; title: string }[];
    expect(papers.length).toBe(5);
    expect(papers.every((p) => p.publication_year >= 2025 && p.publication_year <= 2026)).toBe(true);
    expect(papers.every((p) => /crispr/i.test(p.title))).toBe(true);
    expect(out.total_matches).toBe(countOf(crisprTwoYears));
  });

  it("an empty window is answered as an empty window, with the count the index gave for it", async () => {
    const empty = JSON.stringify({ meta: { count: 0 }, results: [] });
    stub(empty);
    const out = await handleAcademicSearch({ query: "papers on a topic with nothing in the window since 2025" }) as Record<string, any>;
    expect(out.total_matches).toBe(0);
    expect(out.paper_titles).toEqual([]);
    expect(String(out.answer)).toContain("publication window");
    expect(String(out.answer)).toContain("not proof no paper exists");
  });
});
