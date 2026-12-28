import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const scratch = mkdtempSync("/tmp/event-strip-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// The search bodies are the real ones, captured from the venue on 2026-12-26: the exact ask returns its
// own market (closed, UMA resolved, clean 0/1 pair) and the fragment "50AM ET" returns three unrelated
// markets, one of which is the December Bitcoin market that made the handler refuse. Stubbing them is what
// makes this a guard rather than a report on today's network: the wrong-market body is always available to
// the code under test, so a strip that truncates will always find it.
vi.mock("../src/handlers/eventSource", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const read = (n: string) => fs.readFileSync(path.join(__dirname, "fixtures/event", n), "utf8");
  return {
    eventBody: vi.fn(async (url: string) => {
      const seen = ((globalThis as { __eventUrls?: string[] }).__eventUrls ??= []);
      seen.push(url);
      if (url.includes("q=50AM")) return { raw: read("fragment-50am-et.json"), url };
      if (url.includes("March%201")) return { raw: read("ethereum-march1-window.json"), url };
      if (url.includes("Bitcoin%20Up%20or%20Down")) return { raw: read("bitcoin-family.json"), url };
      const g = globalThis as { __stripBody?: string; __rawBody?: string };
      if (url.includes("Will%20Apple")) return { raw: g.__stripBody ?? read("bitcoin-family.json"), url };
      if (url.includes("Does%20the%20condition")) return { raw: g.__rawBody ?? read("bitcoin-family.json"), url };
      throw new Error(`unexpected url ${url}`);
    }),
  };
});

import { stripWrapper } from "../src/handlers/eventRewrite";
import { handleEventOutcome } from "../src/handlers/eventOutcome";

afterEach(() => {
  vi.clearAllMocks();
  (globalThis as { __eventUrls?: string[] }).__eventUrls = [];
});

describe("the wrapper strip never truncates a timed market title", () => {
  it("does not strip at a colon that sits inside a clock time", () => {
    expect(stripWrapper("Ethereum Up or Down - March 1, 1:45AM-1:50AM ET")).toBeNull();
    expect(stripWrapper("Bitcoin Up or Down - December 25, 8:45AM-8:50AM ET")).toBeNull();
    // A colon between digits is punctuation inside the question even when it is not a clock. This case is
    // what proves the digit rule is not redundant with the scope rule: the ratio strip keeps every scope
    // token (1 and 2026 both survive), so only the digit rule can refuse it.
    expect(stripWrapper("Will the ratio be 1:1 in 2026?")).toBeNull();
  });

  it("still strips a genuine label in front of the question", () => {
    expect(stripWrapper("Does the condition hold: Will Apple close above $200 in 2026?")).toEqual({
      query: "Will Apple close above $200 in 2026",
      rule: "wrapper_clause",
    });
  });

  it("refuses a strip that would drop the ask's own scope", () => {
    expect(stripWrapper("Question 3: Will Apple close above $200 in 2026?")).toBeNull();
  });

  it("resolves the epoch-246 ask instead of searching its fragment", async () => {
    const r = await handleEventOutcome({ event: "Ethereum Up or Down - March 1, 1:45AM-1:50AM ET" });
    const urls = (globalThis as { __eventUrls?: string[] }).__eventUrls ?? [];
    expect(urls.some((u) => u.includes("q=50AM"))).toBe(false);
    expect(urls.some((u) => u.includes("March%201"))).toBe(true);
    expect(r.outcome).toBe("no");
    expect(r.resolved_yes).toBe(false);
    expect(String(r.answer)).toContain("March 1, 1:45AM-1:50AM ET");
  });
});
