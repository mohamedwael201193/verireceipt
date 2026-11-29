import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Watch } from "../src/personalAgent";

const read = <T>(...p: string[]): T => JSON.parse(readFileSync(join(__dirname, "..", ...p), "utf8")) as T;

interface Snapshot {
  source: string;
  intents: Record<string, { required: string[] }>;
}

const watches = read<Watch[]>("examples", "heartbeat-watches.example.json");
const snapshot = read<Snapshot>("eval", "intent-params-snapshot.json");

describe("shipped example watches match the live intent schema", () => {
  it("ships at least one watch, each with an intent, field and params", () => {
    expect(watches.length).toBeGreaterThan(0);
    for (const w of watches) {
      expect(typeof w.intent).toBe("string");
      expect(w.intent.length).toBeGreaterThan(0);
      expect(typeof w.field).toBe("string");
      expect(w.field.length).toBeGreaterThan(0);
      expect(w.params && typeof w.params === "object").toBe(true);
    }
  });

  for (const w of watches) {
    it(`${w.id} carries every param ${w.intent} requires`, () => {
      const schema = snapshot.intents[w.intent];
      // A new example intent must also be captured in the snapshot, so this
      // test can never silently pass by knowing nothing about the intent.
      expect(schema, `no captured schema for ${w.intent} in eval/intent-params-snapshot.json`).toBeDefined();
      for (const name of schema.required) {
        const value = (w.params as Record<string, unknown>)[name];
        expect(value, `${w.id} is missing required param ${name}`).toBeDefined();
        expect(String(value).trim().length, `${w.id} has an empty ${name}`).toBeGreaterThan(0);
      }
    });
  }

  it("keeps the placeholder miner id marked so a run cannot quietly pay an unintended provider", () => {
    for (const w of watches) {
      const id = w.cross_check?.miner_id;
      if (id && !/^\d+$/.test(String(id))) {
        expect(String((w as unknown as { _comment?: string })._comment ?? "")).toContain(String(id));
      }
    }
  });
});
