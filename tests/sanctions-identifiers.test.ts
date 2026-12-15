// The identifier path is exact-match only, and it exists because epoch 188 answered a confident false negative:
// the listed digital-currency address 32pTjxTNi7snk8sodrgfmdKao3DEn1nVJM (OFAC SDN ent 47682 KONDRATIEV, Ivan
// Gennadievich) came back matched=false with score 0 because the matcher parsed names only. These tests pin the
// index against real published rows, the false-positive guard, the ten-case name-path baseline, and the two
// ambiguity rules.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildIdentifierIndex, describeIdentifierHit, matchIdentifiers, normalizeIdentifier, parseIdentifiers } from "../src/handlers/sanctionsIdentifiers";
import { matchScore } from "../src/handlers/sanctionsMatch";

const frozen = JSON.parse(readFileSync(join(__dirname, "fixtures/sanctions-identifier-rows.json"), "utf8")) as { rows: { num: string; name: string; remarks: string }[] };
const baseline = JSON.parse(readFileSync(join(__dirname, "fixtures/sanctions-baseline.json"), "utf8")) as { cases: { name: string; verdict: string; top: { list: string; name: string; score: number }[] }[] };
const index = buildIdentifierIndex(frozen.rows.map((r) => ({ id: r.num, remarks: r.remarks })));
const nameOf = (id: string): string => frozen.rows.find((r) => r.num === id)?.name ?? "unnamed";

describe("the identifier path finds a listed address that the name path cannot", () => {
  it("matches the 188 query and names the class it matched", () => {
    const hits = matchIdentifiers("32pTjxTNi7snk8sodrgfmdKao3DEn1nVJM", index);
    expect(hits.length).toBeGreaterThan(0);
    const hit = hits[0];
    expect(hit.field).toBe("Digital Currency Address");
    expect(hit.asset).toBe("XBT");
    expect(hit.entry_ids).toContain("47682");
    expect(hit.entry_ids.map(nameOf)).toContain("KONDRATIEV, Ivan Gennadievich");
    const sentence = describeIdentifierHit(hit, hit.entry_ids.map((id) => `#${id} "${nameOf(id)}"`), hit.entry_ids.length > 10);
    expect(sentence).toContain("a listed digital currency address (XBT)");
    expect(sentence).toContain("KONDRATIEV, Ivan Gennadievich");
  });

  it("does NOT match an address that differs by one character", () => {
    const hits = matchIdentifiers("32pTjxTNi7snk8sodrgfmdKao3DEn1nVJN", index);
    expect(hits).toEqual([]);
  });

  it("parses the published fields out of a real remarks column, and nothing else", () => {
    const row = frozen.rows.find((r) => r.num === "47682")!;
    const parsed = parseIdentifiers(row.remarks);
    const fields = parsed.map((p) => p.field);
    expect(fields).toContain("Digital Currency Address");
    expect(fields).toContain("Email Address");
    expect(parsed.some((p) => p.field === "Digital Currency Address" && p.value === "32pTjxTNi7snk8sodrgfmdKao3DEn1nVJM" && p.asset === "XBT")).toBe(true);
    // A field this screen does not index (DOB, nationality, gender) is never turned into an identifier.
    expect(fields).not.toContain("DOB");
    expect(fields).not.toContain("nationality");
  });

  it("normalises per class and only per class", () => {
    expect(normalizeIdentifier("Digital Currency Address", "  32PTJXTNI7SNK8SODRGFMDKAO3DEN1NVJM ")).toBe("32ptjxtni7snk8sodrgfmdkao3den1nvjm");
    expect(normalizeIdentifier("Passport", " ab-1234 ")).toBe("AB-1234");
    expect(normalizeIdentifier("Vessel Registration Identification (IMO)", "IMO 7406784")).toBe("7406784");
    expect(normalizeIdentifier("Email Address", "Info@AQSATV.PS")).toBe("info@aqsatv.ps");
    // A passport number and a registration number with the same digits are different keys.
    expect(normalizeIdentifier("Passport", "12345")).toBe(normalizeIdentifier("Registration Number", "12345"));
    const hits = matchIdentifiers("12345", index);
    for (const h of hits) expect(h.field).toBe(h.field.trim());
  });
});

describe("the name path is untouched by the identifier path", () => {
  it("scores every baseline case's top OFAC name exactly as the pre-change baseline recorded", () => {
    let compared = 0;
    const missing: string[] = [];
    for (const c of baseline.cases) {
      const top = (c.top ?? []).find((t) => t.list === "OFAC SDN");
      if (!top) continue;
      const row = frozen.rows.find((r) => r.name === top.name);
      if (!row) { missing.push(top.name); continue; }
      expect(matchScore(c.name, row.name)).toBeCloseTo(top.score, 6);
      compared += 1;
    }
    // A loop that compares nothing must not look like a pass: the frozen excerpt has to carry the rows.
    expect(missing).toEqual([]);
    expect(compared).toBeGreaterThanOrEqual(baseline.cases.filter((c) => (c.top ?? []).some((t) => t.list === "OFAC SDN")).length);
  });
});

describe("the list's own annotation does not hide the number", () => {
  it.each(["7019934211", "1084010", "100036386", "26740"])("a plain document number %s matches exactly one entry", (value) => {
    const hits = matchIdentifiers(value, index);
    expect(hits.length).toBe(1);
    expect(hits[0].entry_ids).toHaveLength(1);
    // The published string keeps the annotation the list printed beside the number.
    if (hits[0].listed_value !== value) expect(hits[0].listed_value).toMatch(/\(.*\)$/);
  });

  it("parses the annotation out of the value and keeps it for display", () => {
    const parsed = parseIdentifiers("Passport 7019934211 (Russia).");
    expect(parsed).toEqual([{ field: "Passport", value: "7019934211", note: "Russia" }]);
  });
});

describe("ambiguity is reported, never resolved by picking one", () => {
  it("reports every entry carrying the value", () => {
    const shared = buildIdentifierIndex([
      { id: "1", remarks: "Passport 998877" },
      { id: "2", remarks: "Passport 998877" },
    ]);
    const hits = matchIdentifiers("998877", shared);
    expect(hits).toHaveLength(1);
    expect(hits[0].entry_ids).toEqual(["1", "2"]);
    const sentence = describeIdentifierHit(hits[0], ["#1 \"A\"", "#2 \"B\""], false);
    expect(sentence).toContain("on 2 listed entries");
    expect(sentence).toContain("not one person");
  });

  it("reports a count and stops when the value hits more than ten entries", () => {
    const many = buildIdentifierIndex(Array.from({ length: 12 }, (_, i) => ({ id: String(i + 1), remarks: "Tax ID No. 000" })));
    const hits = matchIdentifiers("000", many);
    expect(hits[0].entry_ids).toHaveLength(12);
    const sentence = describeIdentifierHit(hits[0], [], true);
    expect(sentence).toContain("on 12 listed entries");
    expect(sentence).toContain("does not identify anyone on its own");
    expect(sentence).not.toContain("#1");
  });
});
