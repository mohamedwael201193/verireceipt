// The graded shape of epoch 138's near-zero intents: a drawn question the venue has nothing for.
// "Will it rain in Cairo tomorrow?" returned 502 POLYMARKET_BAD_PAYLOAD on the wire because the
// venue answered the search with a body that is not a market list, and parseSearch threw. A 5xx is
// recorded as our own error and zeroes the row, while the contract already carries "unresolved" for
// exactly this case. These tests pin the 200 with no outcome asserted, the failed source named, and
// the refusal to claim a clean no-match when a source did not answer.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/event-outcome-limitation-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());
import { handleEventOutcome } from "../src/handlers/eventOutcome";

const RAIN_Q = "Will it rain in Cairo tomorrow?";

/** The venue's answer to a search it has nothing for, plus the two named fallbacks answering empty. */
function stubSources(gammaBody: string) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: any) => {
    const url = String(typeof input === "string" ? input : input.url);
    calls.push(url);
    if (url.startsWith("https://gamma-api.polymarket.com/")) return new Response(gammaBody, { status: 200 });
    if (url.startsWith("https://en.wikipedia.org/w/rest.php/v1/search/page")) return new Response('{"pages":[]}', { status: 200 });
    if (url.startsWith("https://www.wikidata.org/")) return new Response('{"search":[]}', { status: 200 });
    throw new Error(`unexpected upstream call in this test: ${url}`);
  });
  return calls;
}

describe("a source that cannot be read is a named limitation, never a 5xx", () => {
  it("answers 200 with no outcome asserted when the venue body is not a market list", async () => {
    const calls = stubSources('{"detail":"Not Found"}');
    const result: any = await handleEventOutcome({ event: RAIN_Q });
    expect(result.outcome).toBe("unresolved");
    expect(result.resolved_yes).toBeNull();
    expect(result.winner).toBeNull();
    expect(result.confidence).toBe(0);
    expect(result.verdict).toBe("unresolved");
    expect(String(result.answer)).toContain("No outcome is asserted");
    expect(String(result.answer)).toContain("Polymarket");
    expect(String(result.answer)).toContain("could not be read");
    // It is not allowed to claim that no market matched, because the market list was never read.
    expect(String(result.answer)).not.toContain("No resolved Polymarket market");
    // The limitation names the source that failed, and the search really was attempted.
    expect(calls.some((u) => u.includes("gamma-api.polymarket.com"))).toBe(true);
  });
  it("names only the sources it actually asked when none of them matched", async () => {
    stubSources('{"events":[]}');
    const result: any = await handleEventOutcome({ event: RAIN_Q });
    expect(result.outcome).toBe("unresolved");
    // This ask opens with "Will" and names no year, so the named sources refuse its shape before any read:
    // the sentence says so rather than claiming two searches that never happened.
    expect(String(result.answer)).toContain("No resolved Polymarket market matched this event");
    expect(String(result.answer)).toContain("Wikipedia and Wikidata were not searched");
    expect(String(result.answer)).not.toContain("Wikipedia page or Wikidata record matched");
  });
  it("serves the same limitation when the venue body is not JSON at all", async () => {
    stubSources("<html><body>maintenance</body></html>");
    const result: any = await handleEventOutcome({ event: RAIN_Q });
    expect(result.outcome).toBe("unresolved");
    expect(result.confidence).toBe(0);
    expect(String(result.answer)).toContain("No outcome is asserted");
  });
});
