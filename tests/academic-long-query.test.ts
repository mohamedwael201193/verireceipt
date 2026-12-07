import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
vi.mock("../src/core/storage", () => ({ saveReceipt: vi.fn(async () => {}) }));
import { saveReceipt } from "../src/core/storage";
import { handleAcademicSearch, fitSearchQuery } from "../src/handlers/academicSearch";
import { resetOpenAlexForTests } from "../src/handlers/openAlexAcademic";

// Real OpenAlex body (tests/fixtures, retrieved 2026-11-25). The questions are synthetic, labelled by length.
const raw = readFileSync("tests/fixtures/openalex-works-20261125.json", "utf8");
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); resetOpenAlexForTests(); });

function stubOpenAlex(): string[] {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (u: unknown) => { seen.push(String(u)); return new Response(raw); });
  return seen;
}
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const words = (n: number) => Array.from({ length: n }, (_, i) => `graph${i}`).join(" ");
const evidenceOf = () => JSON.parse(String(vi.mocked(saveReceipt).mock.calls[0][1])) as Record<string, unknown>;
const searchOf = (url: string) => decodeURIComponent(new URL(url).searchParams.get("search") ?? "");

describe("ACADEMIC_SEARCH_GENERAL long questions", () => {
  it("a 200-byte question is unchanged and unflagged, in the result and in the receipt", async () => {
    const seen = stubOpenAlex();
    const q = words(30).slice(0, 200).trimEnd();
    const out = await handleAcademicSearch({ query: q });
    expect(out).not.toHaveProperty("query_truncated");
    expect(evidenceOf()).not.toHaveProperty("query_truncated");
    expect(evidenceOf()).not.toHaveProperty("used_query");
    expect(String(out.answer)).not.toContain("longer than the search slot");
    expect(searchOf(seen[0])).toBe(q.toLowerCase());
  });
  it.each([300, 1500])("a %s-byte question is answered 200 and flagged, searched by its first words", async (n) => {
    const seen = stubOpenAlex();
    const q = words(400).slice(0, n);
    const out = await handleAcademicSearch({ query: q }) as Record<string, any>;
    expect(out.query_truncated).toBe(true);
    expect(out.original_bytes).toBe(bytes(q.trim()));
    expect(bytes(out.used_query)).toBeLessThanOrEqual(256);
    // ends on a word boundary: the next character of the question is a space or the end
    expect(q.startsWith(out.used_query)).toBe(true);
    expect(/\s/.test(q[out.used_query.length] ?? " ")).toBe(true);
    expect(searchOf(seen[0])).toBe(out.used_query.toLowerCase());
    expect(String(out.answer)).toContain(`longer than the search slot (${bytes(q.trim())} bytes)`);
    expect(String(out.answer)).toContain(`first ${bytes(out.used_query)} bytes`);
    expect(String(out.answer)).toContain("do not answer the full question");
    const ev = evidenceOf();
    expect(ev).toMatchObject({ query_truncated: true, original_bytes: bytes(q.trim()), used_query: out.used_query });
  });
  it("a 2000-byte question is accepted and a 2001-byte one is still refused", async () => {
    stubOpenAlex();
    const ok = await handleAcademicSearch({ query: "a".repeat(1998) + " " + "b" }) as Record<string, any>;
    expect(ok.query_truncated).toBe(true);
    await expect(handleAcademicSearch({ query: "x".repeat(2001) })).rejects.toMatchObject({ status: 400, code: "QUERY_TOO_LONG" });
  });
  it("never cuts inside a multibyte character and strips control characters", () => {
    const q = "é".repeat(400);
    const used = fitSearchQuery(q);
    expect(bytes(used)).toBeLessThanOrEqual(256);
    expect(used).toBe("é".repeat(128));
    expect(used).not.toContain("\uFFFD");
    const emoji = fitSearchQuery("😀".repeat(300));
    expect(bytes(emoji)).toBeLessThanOrEqual(256);
    expect(emoji).toBe("😀".repeat(64));
    const ctl = fitSearchQuery("alpha\u0000\u0007beta\n" + words(80));
    expect(ctl).not.toMatch(/[\u0000-\u001f]/);
    expect(ctl.startsWith("alpha beta graph0")).toBe(true);
  });
  it("is deterministic and a short question keeps its exact text", () => {
    const q = words(100);
    expect(fitSearchQuery(q)).toBe(fitSearchQuery(q));
    expect(fitSearchQuery("verifiable compute receipts")).toBe("verifiable compute receipts");
  });
  it("the Crossref fallback carries the same disclosure and searches the shortened text", async () => {
    const cross = readFileSync("tests/fixtures/academic/crossref-verifiable-compute-receipts.json", "utf8"); // real Crossref body
    const seen: string[] = [];
    vi.stubGlobal("fetch", async (u: unknown) => {
      seen.push(String(u));
      if (String(u).includes("openalex")) throw new Error("primary down");
      return new Response(cross);
    });
    const q = words(300).slice(0, 900);
    const out = await handleAcademicSearch({ query: q }) as Record<string, any>;
    const crossUrl = seen.find((u) => u.includes("crossref")) ?? "";
    expect(out.query_truncated).toBe(true);
    expect(decodeURIComponent(new URL(crossUrl).searchParams.get("query.bibliographic") ?? "")).toBe(out.used_query.toLowerCase());
    expect(String(out.answer)).toContain("do not answer the full question");
    const ev = JSON.parse(String(vi.mocked(saveReceipt).mock.calls[0][1])) as Record<string, unknown>;
    expect(ev).toMatchObject({ query_truncated: true, used_query: out.used_query, original_bytes: bytes(q.trim()) });
  });
  it("a question that cleans to nothing is refused 400 with no provider call", async () => {
    const seen = stubOpenAlex();
    await expect(handleAcademicSearch({ query: "\u0001".repeat(300) })).rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
    await expect(handleAcademicSearch({ query: "\u0001\u0002 \u007f" })).rejects.toMatchObject({ status: 400, code: "MISSING_PARAM" });
    expect(seen).toHaveLength(0);
    expect(saveReceipt).not.toHaveBeenCalled();
  });
  it("says 'first N bytes' only for a true prefix, otherwise a cleaned and shortened form", async () => {
    stubOpenAlex();
    const pre = await handleAcademicSearch({ query: words(400).slice(0, 600) }) as Record<string, any>;
    expect(pre.used_query_is_prefix).toBe(true);
    expect(String(pre.answer)).toContain(`only its first ${bytes(pre.used_query)} bytes`);
    resetOpenAlexForTests(); vi.clearAllMocks(); stubOpenAlex();
    const q = "\u0001".repeat(300) + "quantum computing";
    const out = await handleAcademicSearch({ query: q }) as Record<string, any>;
    expect(out.used_query).toBe("quantum computing");
    expect(out.used_query_is_prefix).toBe(false);
    expect(String(out.answer)).toContain("a cleaned and shortened form of the question (17 of 317 bytes)");
    expect(String(out.answer)).not.toContain("only its first");
  });
  it("the receipt carries the sha256 of the original question, not its text", async () => {
    stubOpenAlex();
    const q = words(400).slice(0, 700);
    const out = await handleAcademicSearch({ query: q }) as Record<string, any>;
    const { createHash } = await import("node:crypto");
    expect(out.original_sha256).toBe(createHash("sha256").update(q, "utf8").digest("hex"));
    expect(evidenceOf().original_sha256).toBe(out.original_sha256);
    expect(JSON.stringify(evidenceOf())).not.toContain(q);
  });
  it("a short question with control characters is searched cleaned, not raw", async () => {
    const seen = stubOpenAlex();
    await handleAcademicSearch({ query: "quantum\u0001\u0002computing" });
    expect(searchOf(seen[0])).toBe("quantum computing");
  });
  it("the recent-window cue is read from the whole cleaned question, not the shortened text", async () => {
    const seen = stubOpenAlex();
    const q = words(60) + " latest";
    const out = await handleAcademicSearch({ query: q }) as Record<string, any>;
    expect(out.used_query).not.toContain("latest");
    expect(out.recent_window).toBeTruthy();
    // The window is a filter; the index keeps its own relevance order inside it.
    expect(seen[0]).toMatch(/filter=publication_year:\d{4}-\d{4}/);
    expect(seen[0]).not.toContain("sort=publication_date");
  });
});
