import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const scratch = mkdtempSync("/tmp/event-family-tests-");
process.env.SQLITE_PATH = join(scratch, "receipts.sqlite");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const fixture = (n: string) => readFileSync(join(__dirname, "fixtures/event", n), "utf8");

vi.mock("../src/handlers/eventSource", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const read = (n: string) => fs.readFileSync(path.join(__dirname, "fixtures/event", n), "utf8");
  return {
    eventBody: vi.fn(async (url: string) => {
      const g = globalThis as { __eventUrls?: string[]; __familyBody?: string };
      (g.__eventUrls ??= []).push(url);
      if (url.includes("Bitcoin%20Up%20or%20Down")) return { raw: g.__familyBody ?? read("bitcoin-family.json"), url };
      if (url.includes("March%201")) return { raw: read("ethereum-march1-window.json"), url };
      throw new Error(`unexpected url ${url}`);
    }),
  };
});
vi.mock("../src/handlers/eventWikipedia", async () => {
  const { ApiError } = await import("../src/core/errors");
  return { wikipediaEventOutcome: vi.fn(async () => { throw new ApiError(404, "EVENT_NOT_FOUND", "stub: no Wikipedia page for this event"); }) };
});
vi.mock("../src/handlers/eventWikidata", () => ({ wikidataEventOutcome: vi.fn(async () => null) }));

import { handleEventOutcome } from "../src/handlers/eventOutcome";

afterEach(() => {
  vi.clearAllMocks();
  const g = globalThis as { __eventUrls?: string[]; __familyBody?: string };
  g.__eventUrls = [];
  delete g.__familyBody;
});

describe("a family name asserts the most recent resolved market", () => {
  it("asserts the most recent resolved market and names the window in the answer", async () => {
    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.event).toBe("Bitcoin Up or Down - April 2, 9:50PM-9:55PM ET");
    expect(r.outcome).toBe("no");
    expect(r.resolved_yes).toBe(false);
    expect(String(r.answer)).toContain("April 2, 9:50PM-9:55PM ET");
    expect(String(r.answer)).toContain("3 markets matched it");
    expect(String(r.answer)).toContain("most recent RESOLVED");
  });

  it("never asserts an unresolved market, even when it is the most recent", async () => {
    const body = JSON.parse(fixture("bitcoin-family.json")) as { events: { markets: Record<string, unknown>[] }[] };
    const markets = body.events.flatMap((e) => e.markets);
    const newest = markets.reduce((a, b) => (Date.parse(String(a.endDate)) > Date.parse(String(b.endDate)) ? a : b));
    delete newest.umaResolutionStatus;
    newest.endDate = "2027-01-01T00:00:00Z";
    expect(newest.umaResolutionStatus).toBeUndefined();
    expect(Date.parse(String(newest.endDate))).toBeGreaterThan(Math.max(...markets.filter((m) => m !== newest).map((m) => Date.parse(String(m.endDate)))));
    (globalThis as { __familyBody?: string }).__familyBody = JSON.stringify(body);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.event).toBe("Bitcoin Up or Down - March 19, 11:10PM-11:15PM ET");
    expect(r.event).not.toBe(newest.question);
  });

  it("a family with no resolved market still refuses with the same null body", async () => {
    const body = JSON.parse(fixture("bitcoin-family.json")) as { events: { markets: Record<string, unknown>[] }[] };
    const markets = body.events.flatMap((e) => e.markets);
    for (const m of markets) delete m.umaResolutionStatus;
    expect(markets.length).toBeGreaterThan(1);
    expect(markets.every((m) => m.umaResolutionStatus === undefined)).toBe(true);
    (globalThis as { __familyBody?: string }).__familyBody = JSON.stringify(body);

    const r = await handleEventOutcome({ event: "Bitcoin Up or Down" });
    expect(r.outcome).toBeNull();
    expect(r.resolved_yes).toBeNull();
    expect(r.measured).toBe(false);
    expect(r.receipt_stored).toBe(false);
  });

  it("an exact-window ask is asserted exactly as before, with no family note", async () => {
    const r = await handleEventOutcome({ event: "Ethereum Up or Down - March 1, 1:45AM-1:50AM ET" });
    expect(r.event).toBe("Ethereum Up or Down - March 1, 1:45AM-1:50AM ET");
    expect(r.outcome).toBe("no");
    expect(String(r.answer)).not.toContain("family");
  });
});
