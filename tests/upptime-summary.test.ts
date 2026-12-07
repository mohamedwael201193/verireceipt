// Upptime summary reader. The four fixtures are the real published summary.json files, captured 2026-12-07 from each
// instance's default branch; the percentages asserted below are the ones those files print, not invented values.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compareWindow, parseUpptimeSummary, readPercent, selectEntry, thresholdFieldFor, WINDOW_FIELD } from "../src/handlers/upptimeSummary";

const load = (n: string) => parseUpptimeSummary(readFileSync(join(__dirname, "fixtures/upptime", n), "utf8"));
const upptime = load("upptime-upptime.json");
const canonical = load("canonical-upptime.json");
const off = load("openfoodfacts-openfoodfacts-upptime.json");
const searx = load("searxng-searx-instances-uptime.json");

describe("the four published instances parse to the entry counts they publish", () => {
  it("carries 4, 38, 43 and 81 entries", () => {
    expect(upptime).toHaveLength(4);
    expect(canonical).toHaveLength(38);
    expect(off).toHaveLength(43);
    expect(searx).toHaveLength(81);
  });

  it("every entry prints five two-decimal percentages, so none is silently read as a rounded figure", () => {
    for (const entries of [upptime, canonical, off, searx]) {
      for (const e of entries) {
        for (const f of ["uptime", "uptimeDay", "uptimeWeek", "uptimeMonth", "uptimeYear"]) expect(readPercent(e, f)).toBeTypeOf("number");
      }
    }
  });

  it("a one-decimal or missing percentage is refused rather than rounded", () => {
    const bad = { ...upptime[0], uptime: "99.9%" };
    expect(() => readPercent(bad, "uptime")).toThrow(/two-decimal/);
    expect(() => readPercent({ ...upptime[0], uptime: "" }, "uptime")).toThrow(/two-decimal/);
  });
});

describe("the window decides the field, and the threshold field is the other window", () => {
  it("maps the four windows and their thresholds", () => {
    expect(WINDOW_FIELD["24h"]).toBe("uptime");
    expect(WINDOW_FIELD["7d"]).toBe("uptimeWeek");
    expect(WINDOW_FIELD.month).toBe("uptimeMonth");
    expect(WINDOW_FIELD.year).toBe("uptimeYear");
    expect(thresholdFieldFor("24h")).toBe("uptimeYear");
    expect(thresholdFieldFor("7d")).toBe("uptimeYear");
    expect(thresholdFieldFor("month")).toBe("uptimeYear");
    expect(thresholdFieldFor("year")).toBe("uptimeMonth");
  });

  it("reports both printed percentages and the inclusive comparison for a 24h question", () => {
    const google = selectEntry(upptime, "google");
    const c = compareWindow(google, "24h");
    expect(c.window_field).toBe("uptime");
    expect(c.threshold_field).toBe("uptimeYear");
    expect(c.measured_pct).toBe(readPercent(google, "uptime"));
    expect(c.threshold_pct).toBe(readPercent(google, "uptimeYear"));
    expect(c.verdict).toBe(c.measured_pct >= c.threshold_pct ? "meets" : "below");
  });

  it("an annual question takes the monthly threshold, which can invert the 24h verdict", () => {
    // At least one entry on the board must have a 24h figure on one side of its annual figure and an annual figure on
    // the other side of its monthly figure; if none did, this rule would be untested by real data.
    const rows = [...upptime, ...canonical, ...off, ...searx];
    const inverted = rows.find((e) => {
      const d = compareWindow(e, "24h"), y = compareWindow(e, "year");
      return d.verdict !== y.verdict;
    });
    expect(inverted).toBeDefined();
    const y = compareWindow(inverted!, "year");
    expect(y.window_field).toBe("uptimeYear");
    expect(y.threshold_field).toBe("uptimeMonth");
  });

  it("an exact tie is inclusive, not below", () => {
    const tied = { ...upptime[0], uptime: "99.50%", uptimeYear: "99.50%" };
    expect(compareWindow(tied, "24h").verdict).toBe("meets");
  });
});

describe("selecting the entry a question names", () => {
  it("finds by slug and by name, case-insensitively", () => {
    expect(selectEntry(upptime, "google").name).toBe("Google");
    expect(selectEntry(upptime, "Hacker News").slug).toBe(selectEntry(upptime, "hacker news").slug);
  });

  it("refuses a name the publication does not carry, instead of picking the first row", () => {
    expect(() => selectEntry(upptime, "Zoom")).toThrow(/not an entry in this publication/);
    expect(() => selectEntry(upptime, "")).toThrow(/no service was named/);
  });
});

describe("the fixtures are pinned to a commit, so a later run reads the same bytes", () => {
  it("every fixture names the sha it was captured at, and that sha is in the URL it came from", () => {
    const pins = JSON.parse(readFileSync(join(__dirname, "fixtures/upptime/pins.json"), "utf8")) as { repo: string; sha: string; path: string; source_url: string }[];
    expect(pins).toHaveLength(4);
    for (const p of pins) {
      expect(p.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(p.source_url).toContain(`/${p.sha}/history/summary.json`);
      const entries = parseUpptimeSummary(readFileSync(join(__dirname, "..", p.path), "utf8"));
      expect(entries.length).toBeGreaterThan(3);
    }
  });
});
