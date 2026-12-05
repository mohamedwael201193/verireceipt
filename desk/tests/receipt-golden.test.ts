import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureAll, GOLDEN_CASES } from "./receipt-golden.cases";

const golden = JSON.parse(readFileSync(join(__dirname, "fixtures", "receipt-level-golden.json"), "utf8"));

describe("receipt-level checks: golden fixture from the pre-extraction commit", () => {
  it("matches the buy path's recorded verdicts exactly", async () => {
    expect(await captureAll()).toEqual(golden);
  });
  it("covers the branches the extraction touches", () => {
    expect(golden.map((g: { name: string }) => g.name)).toEqual(GOLDEN_CASES.map(c => c.name));
    const fresh = golden.filter((g: { checks: { name: string; ok: boolean }[] }) =>
      g.checks.some(c => c.name === "receipt intent and timestamp match frozen research" && c.ok));
    const stale = golden.filter((g: { checks: { name: string; ok: boolean }[] }) =>
      g.checks.some(c => c.name === "receipt intent and timestamp match frozen research" && !c.ok));
    expect(fresh.length).toBe(11);
    expect(stale.map((g: { name: string }) => g.name)).toEqual([
      "receipt at now plus 5001 ms",
      "receipt one ms past now minus max_age",
      "receipt predates the plan",
    ]);
  });
});
