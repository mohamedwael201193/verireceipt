import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

const scratch = mkdtempSync("/tmp/event-ask-length-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// The venue's answer to every ask here is an empty page, so an accepted ask ends as an unresolved answer and a
// refused one throws before the search is ever made. The point of the file is the boundary, not the answer.
vi.mock("../src/handlers/eventSource", () => ({
  eventBody: vi.fn(async (url: string) => {
    ((globalThis as { __eventUrls?: string[] }).__eventUrls ??= []).push(url);
    return { raw: JSON.stringify({ events: [] }), url };
  }),
}));
vi.mock("../src/handlers/eventWikipedia", async () => {
  const { ApiError } = await import("../src/core/errors");
  return { wikipediaEventOutcome: vi.fn(async () => { throw new ApiError(404, "EVENT_NOT_FOUND", "stub: no page"); }) };
});
vi.mock("../src/handlers/eventWikidata", () => ({ wikidataEventOutcome: vi.fn(async () => null) }));

import { handleEventOutcome, EVENT_MAX_CHARS } from "../src/handlers/eventOutcome";

afterEach(() => {
  vi.clearAllMocks();
  (globalThis as { __eventUrls?: string[] }).__eventUrls = [];
});

/** An ask of exactly `n` characters, built rather than pasted. */
function askOfLength(n: number): string {
  const base = "Will the Portland Trail Blazers win the Western Conference";
  let s = base;
  while (s.length < n) s += " again";
  return s.slice(0, n - 1) + "?";
}

describe("the ask cap is the observed distribution, not a round number", () => {
  it("is 256", () => {
    expect(EVENT_MAX_CHARS).toBe(256);
  });

  it("answers a 201-character ask, which the old cap refused", async () => {
    const ask = askOfLength(201);
    expect(ask.length).toBe(201);          // the input's own shape, before its behaviour
    expect(ask.endsWith("?")).toBe(true);
    const r = await handleEventOutcome({ event: ask });
    expect(r.outcome).toBe("unresolved");   // searched, then no market: an answer, not a 400
    const urls = (globalThis as { __eventUrls?: string[] }).__eventUrls ?? [];
    expect(urls.length).toBeGreaterThan(0);
    expect(urls[0]).toContain(encodeURIComponent(ask.slice(0, 40)));
  });

  it("answers a 256-character ask, the boundary itself", async () => {
    const ask = askOfLength(256);
    expect(ask.length).toBe(256);
    const r = await handleEventOutcome({ event: ask });
    expect(r.outcome).toBe("unresolved");
    const urls = (globalThis as { __eventUrls?: string[] }).__eventUrls ?? [];
    expect(urls.length).toBeGreaterThan(0);
  });

  it("refuses a 257-character ask with EVENT_TOO_LONG, and never searches it", async () => {
    const ask = askOfLength(257);
    expect(ask.length).toBe(257);
    await expect(handleEventOutcome({ event: ask })).rejects.toMatchObject({ code: "EVENT_TOO_LONG" });
    const urls = (globalThis as { __eventUrls?: string[] }).__eventUrls ?? [];
    expect(urls.length).toBe(0);            // refused before any upstream call
  });
});
