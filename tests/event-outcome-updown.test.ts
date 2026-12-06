// Real resolved Polymarket Up/Down bodies, retrieved from the gamma API. The two cover both
// directions: one where Up won, one where Down won. The question is "Bitcoin Up or Down - ...",
// which names Up first, so Up is the yes side of the contract.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveMarket } from "../src/handlers/eventOutcome";
import type { PmMarket } from "../src/handlers/eventOutcome";

const upWon = JSON.parse(readFileSync(join(__dirname, "fixtures/event-outcome/polymarket-updown-up-won.json"), "utf8"));
const downWon = JSON.parse(readFileSync(join(__dirname, "fixtures/event-outcome/polymarket-updown-down-won.json"), "utf8"));
function market(body: any, question?: string): PmMarket {
  return {
    question: question ?? body.question,
    closed: body.closed === true,
    closedKnown: typeof body.closed === "boolean",
    umaStatus: body.umaResolutionStatus,
    outcomes: JSON.parse(body.outcomes),
    prices: JSON.parse(body.outcomePrices),
    slug: body.slug,
  } as unknown as PmMarket;
}

describe("Up/Down markets map to the yes/no contract through the question", () => {
  it("the real bodies are what this file claims", () => {
    expect(upWon.outcomes).toBe('["Up", "Down"]');
    expect(upWon.outcomePrices).toBe('["1", "0"]');
    expect(downWon.outcomes).toBe('["Up", "Down"]');
    expect(downWon.outcomePrices).toBe('["0", "1"]');
    expect(upWon.umaResolutionStatus).toBe("resolved");
    expect(downWon.umaResolutionStatus).toBe("resolved");
  });

  it("Up winning resolves yes", () => {
    const r: any = resolveMarket(market(upWon));
    expect(r.outcome).toBe("yes");
    expect(r.resolved_yes).toBe(true);
    expect(r.winner).toBe("Up");
    expect(r.mapping).toContain('names "Up" first');
  });

  it("Down winning resolves no", () => {
    const r: any = resolveMarket(market(downWon));
    expect(r.outcome).toBe("no");
    expect(r.resolved_yes).toBe(false);
    expect(r.winner).toBe("Down");
  });

  it("a question that names Down first flips the mapping, so the label alone never decides", () => {
    const q = "Bitcoin Down or Up - February 23, 11:25AM-11:30AM ET";
    const up: any = resolveMarket(market(upWon, q));
    expect(up.resolved_yes).toBe(false);
    expect(up.outcome).toBe("no");
    expect(up.mapping).toContain('names "Down" first');
    const down: any = resolveMarket(market(downWon, q));
    expect(down.resolved_yes).toBe(true);
    expect(down.outcome).toBe("yes");
  });

  it("a question that names neither side is refused, never guessed", () => {
    expect(() => resolveMarket(market(upWon, "Bitcoin price at 9:55PM ET"))).toThrowError(/NON_BINARY_MARKET|must have exactly Yes and No/);
  });

  it("labels that are neither Yes/No nor Up/Down still refuse", () => {
    const other: any = { ...market(upWon), outcomes: ["Higher", "Lower"], prices: ["1", "0"] };
    expect(() => resolveMarket(other)).toThrowError(/NON_BINARY_MARKET|must have exactly Yes and No/);
  });
});
