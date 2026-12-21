// BEFORE/AFTER HARNESS (21 Dec). Not part of the suite and not committed: it needs the live sanctions lists.
// The word counts below are an APPROXIMATION of a 512-token window (380 words), never a measurement.
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
const scratch = mkdtempSync("/tmp/sanctions-harness-");
process.env.SQLITE_PATH = join(scratch, "s.sqlite");
import { handleSanctionsScreen, resetSanctionsCacheForTests } from "../src/handlers/sanctionsScreening";

const BASE = JSON.parse(readFileSync("/downloads/sanctions-baseline-epoch226.json", "utf8")) as Array<{ name: string; matched: boolean; answer: string; answer_len: number; match_score: number }>;
const words = (t: string) => t.split(/\s+/).filter(Boolean);
const firstWords = (t: string, n: number) => words(t).slice(0, n).join(" ");

describe("sanctions reorder harness", () => {
  it("before/after over the fourteen spellings", async () => {
    resetSanctionsCacheForTests();
    const rows: any[] = [];
    for (const b of BASE) {
      const out = (await handleSanctionsScreen({ name: b.name })) as any;
      const after = String(out.answer);
      rows.push({ name: b.name, matchedBefore: b.matched, matchedAfter: out.matched, verdict: out.verdict,
        beforeLen: b.answer_len, afterLen: after.length, beforeWords: words(b.answer).length, afterWords: words(after).length,
        before: b.answer, after, entity: out.entity, on_list: out.on_list, sanctioned: out.sanctioned });
    }
    for (const r of rows) {
      console.log("ROW", JSON.stringify({ name: r.name, matchedBefore: r.matchedBefore, matchedAfter: r.matchedAfter, verdict: r.verdict,
        beforeLen: r.beforeLen, afterLen: r.afterLen, beforeWords: r.beforeWords, afterWords: r.afterWords,
        entity: r.entity, on_list: r.on_list, sanctioned: r.sanctioned }));
      const pos = (text: string, probe: string) => { const i = text.indexOf(probe); return i < 0 ? null : words(text.slice(0, i)).length; };
      console.log("POS", JSON.stringify({ name: r.name,
        before_programmes: [pos(r.before, "UKRAINE-EO13662"), pos(r.before, "RUSSIA-EO14024")],
        after_programmes: [pos(r.after, "UKRAINE-EO13662"), pos(r.after, "RUSSIA-EO14024")],
        before_listedby: pos(r.before, "Listed by"), after_listedby: pos(r.after, "Listed by"),
        before_identifier: pos(r.before, "Identifier path:"), after_identifier: pos(r.after, "Identifier path:"),
        before_scoring: pos(r.before, "Best name-similarity"), after_scoring: pos(r.after, "Best name-similarity") }));
      console.log("AFTER_FIRST_380_WORDS", JSON.stringify({ name: r.name, text: firstWords(r.after, 380) }));
    }
    // the two matches must keep programmes inside the approximate window
    for (const r of rows.filter((x) => x.matchedBefore)) {
      const a = r.after;
      const w = words(a.slice(0, a.indexOf("UKRAINE-EO13662"))).length;
      expect(w).toBeLessThan(380);
    }
  }, 600_000);
});
