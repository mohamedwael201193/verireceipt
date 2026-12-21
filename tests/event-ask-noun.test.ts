// EVENT_OUTCOME_RESOLUTION_GENERAL: a trailing noun that names the FIELD, not the event (2026-12-21).
//
// The same event was answered two ways in one window: "2024 United States Presidential Election" verified
// three times with receipts, and "2024 United States presidential election winner" - one appended word -
// was answered unresolved, because the exact-title lookup searched the appended word and the Wikidata gate
// wants "winner of X" rather than "X winner". Eight of the last twelve epochs scored 0.0012-0.0014 against a
// field top of 0.9958-0.9977, so this shape is the expensive one.
//
// The gate keeps refusing; what changes is that the same event, one word longer, is still recognised.
import { describe, expect, it } from "vitest";
import { namedEvent } from "../src/handlers/eventWikipedia";
import { wikidataTitle } from "../src/handlers/eventWikidata";

describe("a trailing field noun names the same event", () => {
  it("strips the appended word Wikipedia's exact-title lookup missed on", () => {
    expect(namedEvent("2024 United States presidential election winner")).toBe("2024 United States presidential election");
    expect(namedEvent("2024 United States presidential election result")).toBe("2024 United States presidential election");
    expect(namedEvent("2024 United States presidential election final outcome")).toBe("2024 United States presidential election");
    expect(namedEvent("Resolve official outcome for the 2024 United States presidential election winner")).toBe("2024 United States presidential election");
  });

  it("does not reduce an ask whose own title continues past the field word", () => {
    expect(namedEvent("2024 United States presidential election winner acceptance speech")).toBe("2024 United States presidential election winner acceptance speech");
    expect(namedEvent("2024 Republican Party presidential primaries winner runoff")).toContain("runoff");
  });

  it("still refuses an ask that names no dated event at all", () => {
    for (const ask of ["United States presidential election winner", "did the 2024 United States presidential election happen"]) {
      try { namedEvent(ask); throw new Error("should have refused: " + ask); }
      catch (e) { expect((e as { code?: string }).code).toBe("EVENT_SHAPE_REFUSED"); }
    }
  });

  it("converts 'X winner' into the 'winner of X' form Wikidata already accepts, and nothing wider", () => {
    expect(wikidataTitle("2024 United States presidential election winner")).toBe("2024 United States presidential election");
    expect(wikidataTitle("winner of the 2024 United States presidential election")).toBe("2024 United States presidential election");
    expect(wikidataTitle("2024 United States presidential election")).toBeNull();
    expect(wikidataTitle("2024 United States presidential election winner acceptance speech")).toBeNull();
    expect(wikidataTitle("United States presidential election winner")).toBeNull();
  });
});
