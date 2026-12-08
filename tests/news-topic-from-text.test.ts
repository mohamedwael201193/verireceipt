// A drawn question arrives with its wording intact ("What are the latest headlines about OpenAI?").
// Searching that sentence literally matched nothing, so the answer fell back to "closest headlines"
// that had nothing to do with the topic. The topic the sentence names is read out of it instead.
// A bare topic is searched exactly as before, and a phrasing with no recognised lead-in is left alone.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/news-topic-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); resetNewsCircuitForTests(); resetHeadlineFeedsForTests(); });
import { resetHeadlineFeedsForTests } from "../src/handlers/newsHeadlineFeeds";
import { handleNewsHeadlines, topicFromText } from "../src/handlers/newsHeadlines";
import { resetNewsCircuitForTests } from "../src/handlers/newsSources";

const hn = readFileSync(join(__dirname, "fixtures/news/hn-algolia-openai-7d.json"), "utf8");
const gnews = readFileSync(join(__dirname, "fixtures/news/gnews-rss-openai.xml"), "utf8");
const bbc = readFileSync(join(__dirname, "fixtures/news/bbc-world-rss.xml"), "utf8");
const FROZEN = new Date("2026-11-23T01:00:00Z");

const fetched: string[] = [];
function stub(): void {
  fetched.length = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    const u = String(url);
    fetched.push(u);
    if (u.includes("hn.algolia.com")) return new Response(hn, { status: 200 });
    if (u.includes("news.google.com")) return new Response(gnews, { status: 200 });
    return new Response(bbc, { status: 200 });
  });
}

describe("the topic a question names", () => {
  it("reads the topic out of the phrasings a drawn question uses", () => {
    expect(topicFromText("What are the latest headlines about semiconductor export controls?")).toBe("semiconductor export controls");
    expect(topicFromText("What is the latest news on OpenAI?")).toBe("OpenAI");
    expect(topicFromText("Give me headlines for the Bank of England")).toBe("Bank of England");
    expect(topicFromText("latest news about Tesla")).toBe("Tesla");
  });
  it("leaves a bare topic alone", () => {
    expect(topicFromText("openai")).toBeNull();
    expect(topicFromText("technology")).toBeNull();
    expect(topicFromText("Bank of England")).toBeNull();
  });
  it("refuses to invent a topic when the lead-in names only a generic word", () => {
    expect(topicFromText("What are the latest headlines?")).toBeNull();
    expect(topicFromText("show me the news about news")).toBeNull();
  });
});

describe("the handler's topic", () => {
  it("searches the topic the question names, not the sentence", async () => {
    vi.useFakeTimers(); vi.setSystemTime(FROZEN);
    stub();
    const out: any = await handleNewsHeadlines({ topic: "What are the latest headlines about OpenAI?" });
    expect(out.topic).toBe("OpenAI");
    const hnCall = fetched.find((u) => u.includes("hn.algolia.com"))!;
    expect(decodeURIComponent(hnCall)).toContain("query=OpenAI");
    expect(decodeURIComponent(hnCall)).not.toContain("latest headlines about");
    expect(String(out.answer)).toContain('The topic "OpenAI" was read from the supplied text');
  });
  it("keeps a bare topic exactly as supplied, with no derivation sentence", async () => {
    vi.useFakeTimers(); vi.setSystemTime(FROZEN);
    stub();
    const out: any = await handleNewsHeadlines({ topic: "openai" });
    expect(out.topic).toBe("openai");
    expect(String(out.answer)).not.toContain("was read from the supplied text");
  });
});
