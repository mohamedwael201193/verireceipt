// NEWS_HEADLINES kept its own 120-character topic guard after NEWS_SEARCH was raised to the shared
// NEWS_QUERY_MAX_CHARS = 512 on 22 Dec, so the change that was reported as raising the news cap never touched
// this intent: a 150-character topic was a guaranteed 400 here while the same ask was answered on the search
// path. The epoch 255 row is the evidence - NEWS_HEADLINES scored 0 at rank 20 of 20 with a 400 whose text said
// the topic must be at most 120 characters, on an intent that scored 0.7568 at rank 5 of 22 in 254.
//
// The envelope form is the second half: NEWS_SEARCH unwraps "[intent] X -> {json}" before measuring, and this
// intent did not, so a short topic delivered inside a wrapper could be refused on the wrapper's length.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/news-headlines-cap-");
process.env.SQLITE_PATH = join(scratch, "r.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); resetNewsCircuitForTests(); resetHeadlineFeedsForTests(); });
import { handleNewsHeadlines } from "../src/handlers/newsHeadlines";
import { resetHeadlineFeedsForTests } from "../src/handlers/newsHeadlineFeeds";
import { resetNewsCircuitForTests } from "../src/handlers/newsSources";
import { NEWS_QUERY_MAX_CHARS } from "../src/handlers/newsSearch";

/** Every source answers with an empty but well-formed body, so nothing is claimed and no network is touched. */
function stubEmpty(): void {
  vi.stubGlobal("fetch", async (url: string) => {
    const u = String(url);
    if (u.includes("hn.algolia.com")) return new Response('{"hits":[]}', { status: 200 });
    if (u.includes("news.google.com")) return new Response("<rss><channel></channel></rss>", { status: 200 });
    return new Response("<rss><channel></channel></rss>", { status: 200 });
  });
}

describe("NEWS_HEADLINES uses the shared news cap, not a private 120", () => {
  it("answers a 150-character topic that the private 120 guard refused", async () => {
    stubEmpty();
    // The input's own shape first: this string is longer than the old cap and shorter than the shared one.
    const topic = "global semiconductor supply chain capacity " + "and pricing pressure across fabrication nodes ".repeat(4) + "outlook";
    expect(topic.length).toBeGreaterThan(120);
    expect(topic.length).toBeLessThanOrEqual(NEWS_QUERY_MAX_CHARS);
    const out = (await handleNewsHeadlines({ topic })) as Record<string, unknown>;
    // Answered, not refused: the answer is the handler's own honest no-match, and the topic it read is the one sent.
    expect(out.topic).toBe(topic);
    expect(String(out.answer)).toContain(topic);
  });

  it("still refuses past the shared cap, and the message names the shared cap", async () => {
    stubEmpty();
    const tooLong = "x".repeat(NEWS_QUERY_MAX_CHARS + 1);
    await expect(handleNewsHeadlines({ topic: tooLong })).rejects.toMatchObject({
      code: "TOPIC_TOO_LONG",
      message: `topic must be at most ${NEWS_QUERY_MAX_CHARS} characters`,
    });
  });

  it("unwraps the ask envelope before measuring, so the wrapper's length is not the topic's", async () => {
    stubEmpty();
    const envelope = `[intent] NEWS_HEADLINES_GENERAL -> ${JSON.stringify({ topic: "technology", note: "the router forwarded the whole sentence, and the wrapper carries its own length " + "which is not the topic ".repeat(6) })}`;
    // The envelope itself is well past the old cap; the topic inside it is short.
    expect(envelope.length).toBeGreaterThan(120);
    const out = (await handleNewsHeadlines({ topic: envelope })) as Record<string, unknown>;
    expect(out.topic).toBe("technology");
  });

  it("unwraps an envelope that carries only the subject alias, not the whole wrapper as a topic", async () => {
    stubEmpty();
    // "subject" is one of the aliases this handler accepts, so an envelope carrying only it must unwrap too.
    const envelope = `[intent] NEWS_HEADLINES_GENERAL -> ${JSON.stringify({ subject: "technology", note: "the router forwarded the whole sentence and the wrapper has its own length " + "which is not the topic ".repeat(5) })}`;
    expect(envelope.length).toBeGreaterThan(120);
    const out = (await handleNewsHeadlines({ topic: envelope })) as Record<string, unknown>;
    expect(out.topic).toBe("technology");
  });

  it("keeps deriving the topic out of a long question, so a drawn sentence is still answered", async () => {
    stubEmpty();
    const question = "What are the latest headlines about OpenAI?";
    const out = (await handleNewsHeadlines({ topic: question })) as Record<string, unknown>;
    expect(String(out.topic).toLowerCase()).toContain("openai");
    expect(String(out.topic)).not.toBe(question);
  });
});
